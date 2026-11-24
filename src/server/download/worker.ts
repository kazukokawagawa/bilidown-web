import fs from "node:fs/promises";
import path from "node:path";
import type { FileHandle } from "node:fs/promises";

import { getDownloadSelection, hasDownloadSelection } from "@/lib/download-selection";
import type { Codec, DownloadTask, SavedTaskFile, StreamDetail, StreamSource, VideoInfo } from "@/lib/types";

import { buildBiliHeaders, getPlayStreams, getVideoInfo } from "../bili/client";
import { buildDouyinMediaHeaders, getDouyinStreams } from "../douyin/client";
import { buildTikTokMediaHeaders, getTikTokStreams } from "../tiktok/client";
import {
  detectFfmpeg,
  extractAudioToM4a,
  mergeDashToMkv,
  mergeDashToMp4,
  remuxToContainer,
} from "../ffmpeg";
import { ensureDir, resolveDownloadDir, taskTempDir } from "../paths";
import { getSettings } from "../settings";
import { prepareAudioOutput } from "./audio";
import { planOutputPath, type NamingContext, type OutputExtension } from "./naming";
import { prepareTaskResources, saveOutputFile, saveResourceFile } from "./resources";

/**
 * 单个下载任务的执行器（由 TaskManager 调用）。
 * 流程：按选择下载音视频/字幕/弹幕到 .tmp/<taskId>/，完成封装后保存并登记全部文件。
 * 单个文件采用动态分块的多连接下载（Range）：连接下完一块立刻领取下一块，
 * 不再静态均分——避免快连接早早空转、整文件被最慢的一段拖住。
 */

const MAX_URL_ATTEMPTS = 3;
/** 单文件分块下载的最大并发连接数（与设置项 downloadThreads 上限一致）。 */
const MAX_DOWNLOAD_THREADS = 8;
/** 单个分块的最小/最大字节数：块太大无法动态均衡，太小则请求过多。 */
const MIN_CHUNK_BYTES = 1 * 1024 * 1024;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
/** 每个连接至少连续领取的块数（块数 = 连接数 × 该值）。 */
const CHUNKS_PER_THREAD = 4;
/** 分块总数上限：超大文件也不至于产生成千上万个 Range 请求。 */
const MAX_CHUNKS = 384;
/** 单个分块的最大重试次数（每次从已写入位置续传）。 */
const MAX_PART_ATTEMPTS = 3;
/** 单个连接空闲超时：这么久没有新数据就断开重连（从已写入位置续传）。 */
const PART_IDLE_TIMEOUT_MS = 30_000;

export interface TaskExecutionContext {
  task: DownloadTask;
  signal: AbortSignal;
  patch: (patch: Partial<DownloadTask>) => void;
}

export interface WorkerResult {
  status: "completed" | "error";
  error: string | null;
  filePath?: string | null;
  fileName?: string | null;
  fileSize?: number | null;
  /** 服务端未合并时保存的视频分片路径（format=m4s） */
  videoFilePath?: string | null;
  /** 服务端未合并且含音轨时保存的音频分片路径（format=m4s） */
  audioFilePath?: string | null;
  savedFiles?: SavedTaskFile[];
  format?: DownloadTask["format"];
  qn?: number;
  qualityName?: string;
  codec?: Codec;
  /** 实际选中的音频质量 id（0 表示无音轨/未指定） */
  audioQualityId?: number;
  /** 实际选中的音频质量名称（如「192K」/「Hi-Res 无损」；无音轨为「自动」） */
  audioQualityName?: string;
  /** 实际内嵌的字幕轨道数（0 表示未内嵌） */
  subtitleCount?: number;
  /** 实际获取到的弹幕条数 */
  danmakuCount?: number;
  /** 单独保存弹幕时的弹幕文件夹绝对路径 */
  danmakuPath?: string | null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "未知错误";
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("任务已暂停或取消");
}

/** 可被 AbortSignal 立即中断的延时。 */
function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("任务已暂停或取消"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("任务已暂停或取消"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fileSize(target: string): Promise<number> {
  try {
    const stat = await fs.stat(target);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/** 删除任务临时目录（取消/删除/合并完成后调用）。 */
export async function cleanupTaskTemp(downloadDir: string, taskId: string): Promise<void> {
  await fs.rm(taskTempDir(downloadDir, taskId), { recursive: true, force: true }).catch(() => undefined);
}

function collectUrls(sources: StreamSource[]): string[] {
  const urls: string[] = [];
  for (const source of sources) {
    if (source.url) urls.push(source.url);
    for (const backup of source.backupUrls) {
      if (backup) urls.push(backup);
    }
  }
  return [...new Set(urls)];
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(header);
  return match ? Number.parseInt(match[1], 10) : null;
}

function parseContentRangeStart(header: string | null): number | null {
  if (!header) return null;
  const match = /bytes\s+(\d+)-\d+\/(?:\d+|\*)/i.exec(header);
  return match ? Number.parseInt(match[1], 10) : null;
}

function normalizeThreads(threads: number): number {
  const value = Math.trunc(threads);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(MAX_DOWNLOAD_THREADS, value);
}

/** 探测服务器是否支持 Range 并返回文件总大小；不支持/拿不到总大小返回 null。 */
async function probeRangeTotal(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<number | null> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { ...headers, Range: "bytes=0-0" },
      cache: "no-store",
      redirect: "follow",
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
  try {
    if (response.status !== 206) return null;
    const total = parseContentRangeTotal(response.headers.get("content-range"));
    return total !== null && total > 0 ? total : null;
  } finally {
    // 探测响应必须关闭，否则连接泄漏
    await response.body?.cancel().catch(() => undefined);
  }
}

interface ChunkLayout {
  /** 每块字节数（最后一块可能更小） */
  chunkSize: number;
  /** 总块数 */
  count: number;
}

/**
 * 动态分块规划：把文件切成较小的块，连接下完一块就领取下一块。
 * 块大小 = clamp(total / (连接数 × 4), 1MiB, 8MiB)，并保证总块数不超过 MAX_CHUNKS；
 * 文件太小（只有一块）时返回 count=1，由调用方回退单连接。
 */
function planChunkLayout(total: number, threads: number): ChunkLayout {
  const workers = Math.max(1, Math.min(threads, MAX_DOWNLOAD_THREADS));
  let chunkSize = Math.ceil(total / (workers * CHUNKS_PER_THREAD));
  chunkSize = Math.max(MIN_CHUNK_BYTES, Math.min(MAX_CHUNK_BYTES, chunkSize));
  chunkSize = Math.max(chunkSize, Math.ceil(total / MAX_CHUNKS));
  chunkSize = Math.min(chunkSize, total);
  return { chunkSize, count: Math.ceil(total / chunkSize) };
}

/** 定位写入完整一块数据：fs.write 可能只写入一部分，需要循环直到写完。 */
async function writeAt(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await handle.write(chunk, offset, chunk.byteLength - offset, position + offset);
    if (result.bytesWritten <= 0) throw new Error("写入文件失败（写入 0 字节）");
    offset += result.bytesWritten;
  }
}

interface DownloadInChunksOptions {
  label: string;
  url: string;
  headers: Record<string, string>;
  destination: string;
  threads: number;
  signal: AbortSignal;
  onBytes: (downloaded: number, total: number) => void;
}

/**
 * 动态分块多连接下载：Range 探测 -> 连接按需领取分块 -> 定位写入 -> 最终大小校验。
 * - 连接下完当前块后立刻领取下一块（老连接结束就继续下一块，快连接不会空转）
 * - 单个连接空闲超过 PART_IDLE_TIMEOUT_MS 会断开并重连，从已写入位置续传
 * - 返回 null 表示服务器不支持 Range 或文件太小，由调用方回退单连接（不视为失败）
 * - 任一块失败会中断其它块、关闭 handle、删除半成品后抛错，调用方再回退单连接
 */
async function downloadInChunks(
  options: DownloadInChunksOptions,
): Promise<{ bytes: number; total: number } | null> {
  const total = await probeRangeTotal(options.url, options.headers, options.signal);
  if (total === null) {
    console.log("[worker] 服务器不支持 Range，使用单连接");
    return null;
  }
  const layout = planChunkLayout(total, options.threads);
  if (layout.count <= 1) {
    console.log(`[worker] ${options.label}文件较小（${total} 字节），使用单连接`);
    return null;
  }
  const workers = Math.min(normalizeThreads(options.threads), layout.count);
  console.log(
    `[worker] 分块下载：${layout.count} 块 · ${workers} 个连接 · 块大小 ${layout.chunkSize} 字节 · 总大小 ${total} 字节`,
  );

  await ensureDir(path.dirname(options.destination));
  const handle = await fs.open(options.destination, "w");
  const chunksController = new AbortController();
  const chunksSignal = chunksController.signal;
  const forwardAbort = () => chunksController.abort();
  if (options.signal.aborted) chunksController.abort();
  else options.signal.addEventListener("abort", forwardAbort, { once: true });

  let closed = false;
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => undefined);
  };
  let downloadedBytes = 0;
  let nextChunk = 0;

  /** 下载单块：独立重试，每次从已写入位置续传；空闲超时会断开重连。 */
  const downloadChunk = async (index: number): Promise<void> => {
    const start = index * layout.chunkSize;
    const end = Math.min(total, start + layout.chunkSize) - 1;
    let written = 0;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < MAX_PART_ATTEMPTS; attempt += 1) {
      throwIfAborted(options.signal);
      if (start + written > end) return;

      const requestStart = start + written;
      const chunkController = new AbortController();
      const forwardChunkAbort = () => chunkController.abort();
      if (chunksSignal.aborted) chunkController.abort();
      else chunksSignal.addEventListener("abort", forwardChunkAbort, { once: true });

      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let stalled = false;
      const bumpIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          stalled = true;
          chunkController.abort();
        }, PART_IDLE_TIMEOUT_MS);
      };

      let response: Response | null = null;
      try {
        bumpIdleTimer();
        response = await fetch(options.url, {
          method: "GET",
          headers: { ...options.headers, Range: `bytes=${requestStart}-${end}` },
          cache: "no-store",
          redirect: "follow",
          signal: chunkController.signal,
        });
        // 必须校验 206 与 Content-Range 起点，避免服务器忽略 Range 时把整文件写到分块偏移
        if (response.status !== 206) {
          throw new Error(`服务器未返回 206（HTTP ${response.status}）`);
        }
        const contentRange = response.headers.get("content-range");
        const rangeStart = parseContentRangeStart(contentRange);
        if (rangeStart === null || rangeStart !== requestStart) {
          throw new Error(`Content-Range 起点不匹配（期望 ${requestStart}，实际 ${String(rangeStart)}）`);
        }
        const rangeTotal = parseContentRangeTotal(contentRange);
        if (rangeTotal !== null && rangeTotal !== total) {
          throw new Error(`Content-Range 总大小不匹配（期望 ${total}，实际 ${rangeTotal}）`);
        }
        if (!response.body) throw new Error("响应体为空");

        for await (const chunk of response.body) {
          if (!chunk.byteLength) continue;
          bumpIdleTimer();
          const remaining = end + 1 - (start + written);
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          await writeAt(handle, slice, start + written);
          written += slice.byteLength;
          downloadedBytes += slice.byteLength;
          options.onBytes(downloadedBytes, total);
        }
        if (start + written <= end) {
          throw new Error(`分块下载不完整（${written}/${end - start + 1} 字节）`);
        }
        return;
      } catch (error) {
        await response?.body?.cancel().catch(() => undefined);
        // 取消/暂停立即抛出，不被重试循环吞掉
        if (options.signal.aborted || chunksSignal.aborted) throw error;
        lastError = error;
        if (attempt + 1 >= MAX_PART_ATTEMPTS) break;
        if (stalled) {
          console.warn(
            `[worker] ${options.label}分块 ${index + 1}/${layout.count} 空闲超时，重建连接续传（已写入 ${written} 字节）`,
          );
        }
        await delay(200 * (attempt + 1), chunksSignal);
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        chunksSignal.removeEventListener("abort", forwardChunkAbort);
      }
    }
    throw new Error(`分块 ${index + 1}/${layout.count} 下载失败：${errorMessage(lastError)}`);
  };

  /** 单个连接的生命周期：领取一块 -> 下完 -> 立刻领取下一块，直到没有剩余块。 */
  const worker = async (): Promise<void> => {
    for (;;) {
      throwIfAborted(options.signal);
      const index = nextChunk;
      if (index >= layout.count) return;
      nextChunk += 1;
      await downloadChunk(index);
    }
  };

  try {
    // 任一块失败先中断其它连接，等全部结束后再关文件（Windows 上打开中的文件无法删除）
    const failures: unknown[] = [];
    await Promise.all(
      Array.from({ length: workers }, () =>
        worker().catch((error: unknown) => {
          if (failures.length === 0) {
            failures.push(error);
            chunksController.abort();
          }
        }),
      ),
    );
    if (failures.length > 0) throw failures[0];

    const stat = await handle.stat();
    if (stat.size !== total) {
      throw new Error(`${options.label}分块下载文件大小校验失败（${stat.size}/${total} 字节）`);
    }
    return { bytes: total, total };
  } catch (error) {
    await closeHandle();
    await fs.rm(options.destination, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    chunksController.abort();
    options.signal.removeEventListener("abort", forwardAbort);
    await closeHandle();
  }
}

interface DownloadFileOptions {
  label: string;
  sources: StreamSource[];
  destination: string;
  headers: Record<string, string>;
  /** 单文件下载线程数（1 表示单连接） */
  threads: number;
  signal: AbortSignal;
  onBytes: (downloaded: number, total: number) => void;
}

/**
 * 下载单个文件。
 * - threads>1 且无可续传数据时：先尝试动态分块多连接，Range 不支持或分块失败自动回退单连接
 * - 已有续传数据（暂停恢复）时：只走单连接 Range 续传，避免分片空洞
 * - 单连接：支持 Range 续传、backupUrl 依次切换、连接中断后重试
 */
async function downloadMediaFile(options: DownloadFileOptions): Promise<{ bytes: number; total: number }> {
  const urls = collectUrls(options.sources);
  if (!urls.length) throw new Error(options.label + "下载地址为空");
  const threads = normalizeThreads(options.threads);
  // 进度单调递增：多线程失败回退单连接时不能让已上报字节数回退
  let reportedBytes = 0;
  const reportBytes = (downloaded: number, total: number) => {
    reportedBytes = Math.max(reportedBytes, downloaded);
    options.onBytes(reportedBytes, total);
  };
  let forceSingle = false;
  let lastError: unknown = null;

  for (const url of urls) {
    for (let attempt = 0; attempt < MAX_URL_ATTEMPTS; attempt += 1) {
      throwIfAborted(options.signal);
      const startSize = await fileSize(options.destination);

      // 1) 动态分块多连接下载：仅从 0 开始时尝试
      if (threads > 1 && startSize === 0 && !forceSingle) {
        try {
          const partResult = await downloadInChunks({
            label: options.label,
            url,
            headers: options.headers,
            destination: options.destination,
            threads,
            signal: options.signal,
            onBytes: reportBytes,
          });
          if (partResult) return partResult;
          forceSingle = true;
        } catch (error) {
          if (options.signal.aborted) throw error;
          console.warn("[worker] 分块下载失败，回退单连接：" + errorMessage(error));
          forceSingle = true;
          lastError = error;
        }
      }

      // 2) 单连接（含 Range 续传 / backupUrl / 断线重试）
      const requestHeaders: Record<string, string> = { ...options.headers };
      if (startSize > 0) requestHeaders.Range = "bytes=" + startSize + "-";

      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: requestHeaders,
          cache: "no-store",
          redirect: "follow",
          signal: options.signal,
        });
      } catch (error) {
        if (options.signal.aborted) throw error;
        lastError = error;
        continue;
      }

      if (response.status === 416) {
        const size = await fileSize(options.destination);
        return { bytes: size, total: size };
      }
      if (!response.ok || !response.body) {
        lastError = new Error("HTTP " + response.status);
        await response.body?.cancel().catch(() => undefined);
        continue;
      }

      const isPartial = response.status === 206;
      const contentLengthHeader = response.headers.get("content-length");
      const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
      const rangeTotal = parseContentRangeTotal(response.headers.get("content-range"));
      const total = isPartial && rangeTotal !== null ? rangeTotal : contentLength + (isPartial ? startSize : 0);
      const baseOffset = isPartial ? startSize : 0;
      const flags = isPartial && startSize > 0 ? "a" : "w";

      let handle: FileHandle | null = null;
      let written = baseOffset;
      let streamError: unknown = null;
      try {
        // 取消/重试可能并发清理临时目录，打开文件前确保目录仍存在
        await ensureDir(path.dirname(options.destination));
        try {
          handle = await fs.open(options.destination, flags);
        } catch (openError) {
          if ((openError as NodeJS.ErrnoException).code !== "ENOENT") throw openError;
          await new Promise((resolve) => setTimeout(resolve, 120));
          await ensureDir(path.dirname(options.destination));
          handle = await fs.open(options.destination, flags);
        }
        for await (const chunk of response.body) {
          await handle.write(chunk);
          written += chunk.byteLength;
          reportBytes(written, total > 0 ? total : written);
        }
        // 最终文件大小校验
        const stat = await handle.stat();
        const actual = stat.size > 0 ? stat.size : written;
        if (total > 0 && actual < total) {
          throw new Error(`连接提前中断（${actual}/${total} 字节）`);
        }
        return { bytes: actual, total: total > 0 ? total : actual };
      } catch (error) {
        streamError = error;
      } finally {
        if (handle) await handle.close().catch(() => undefined);
      }

      if (options.signal.aborted) {
        throw streamError instanceof Error ? streamError : new Error("任务已暂停或取消");
      }
      lastError = streamError;
      // 网络抖动：回到循环使用 Range 续传
    }
  }

  throw new Error(options.label + "下载失败：" + errorMessage(lastError));
}

/** 执行任务主体；失败抛错，暂停/取消由 TaskManager 根据 AbortSignal 判定。 */
export async function executeTask(context: TaskExecutionContext): Promise<WorkerResult> {
  const { signal, patch } = context;
  const task = { ...context.task, ...getDownloadSelection(context.task) };
  if (!hasDownloadSelection(task)) throw new Error("请至少选择一种下载内容");
  throwIfAborted(signal);
  const settings = await getSettings();
  const downloadDir = resolveDownloadDir(settings.downloadDir);
  const tmpDir = taskTempDir(downloadDir, task.id);
  await ensureDir(tmpDir);
  throwIfAborted(signal);

  // 纯字幕/弹幕不依赖播放流或 ffmpeg，避免会员清晰度权限影响文本资源下载。
  const needsMedia = task.downloadVideo || task.saveAudio;
  const ffmpegAvailable = needsMedia ? (await detectFfmpeg(settings.ffmpegPath)).available : false;
  const canMerge = ffmpegAvailable && settings.mergeWithFfmpeg;
  throwIfAborted(signal);

  let videoInfo: VideoInfo | null = null;
  const isDouyin = task.source === "douyin";
  const isTikTok = task.source === "tiktok";
  const isExternalVideo = isDouyin || isTikTok;
  if (!isExternalVideo) {
    try {
      videoInfo = await getVideoInfo({ bvid: task.bvid }, settings.cookie);
    } catch (error) {
      console.warn("[worker] 获取视频信息失败，沿用任务快照:", errorMessage(error));
    }
  }
  throwIfAborted(signal);
  const pageInfo = videoInfo?.pages.find((page) => page.cid === task.cid) ?? videoInfo?.pages[task.page - 1];
  const duration = pageInfo?.duration ?? videoInfo?.duration ?? 0;
  const isListTask = Boolean(task.listTitle?.trim());
  const title = isListTask ? task.title : (videoInfo?.title ?? task.title);
  const partTitle = isListTask ? (task.partTitle || task.title) : (pageInfo?.title ?? task.partTitle);
  const upName = videoInfo?.owner.name ?? task.upName;
  const warnings: string[] = [];

  let selected: StreamDetail | null = null;
  const videoTmp = path.join(tmpDir, isExternalVideo ? "video.mp4" : "video.m4s");
  const audioTmp = path.join(tmpDir, "audio.m4s");
  const extractedAudioTmp = path.join(tmpDir, "extracted-audio.m4a");
  if (needsMedia) {
    selected = isTikTok
      ? (await getTikTokStreams(task.bvid)).selected
      : isDouyin
      ? (await getDouyinStreams(task.bvid, task.qn, task.codec, task.audioOnly)).selected
      : (await getPlayStreams({
          bvid: task.bvid,
          cid: task.cid,
          qn: task.qn,
          codec: task.codec,
          audioOnly: !task.downloadVideo,
          audioQualityId: task.audioQualityId > 0 ? task.audioQualityId : undefined,
          cookie: settings.cookie,
          duration,
        })).selected;
    throwIfAborted(signal);
    if (task.downloadVideo && !selected.video) throw new Error("该视频没有可用的视频流");
    if (task.saveAudio && !selected.audio && !selected.audioEmbedded) {
      warnings.push("该视频没有可用的音频流，未保存独立音频");
    }

    const extractEmbeddedAudio = isExternalVideo && task.saveAudio && Boolean(selected.audioEmbedded);
    if (extractEmbeddedAudio && !ffmpegAvailable && !task.downloadVideo) {
      throw new Error((isDouyin ? "抖音" : "TikTok") + "纯音频下载需要可用的服务端 FFmpeg 才能从 MP4 提取音轨");
    }
    const downloadVideoSource = task.downloadVideo || extractEmbeddedAudio;
    const expectsVideo = downloadVideoSource && Boolean(selected.video);
    const expectsAudio = Boolean(selected.audio);
    const expectedTotal = (expectsVideo ? (selected.video?.size ?? 0) : 0) + (selected.audio?.size ?? 0);
    patch({
      qn: selected.qn,
      qualityName: selected.label,
      codec: selected.codec,
      audioQualityId: selected.audioQuality?.id ?? 0,
      audioQualityName: selected.audioQuality?.label ?? "自动",
      totalBytes: expectedTotal,
    });
    const headers = isTikTok ? buildTikTokMediaHeaders() : isDouyin ? buildDouyinMediaHeaders() : buildBiliHeaders(settings.cookie);
    const threads = normalizeThreads(settings.downloadThreads);
    const progress = { videoDone: 0, videoTotal: 0, audioDone: 0, audioTotal: 0 };
    let totalBytes = expectedTotal;
    const reportProgress = () => {
      const downloaded = progress.videoDone + progress.audioDone;
      const measuredTotal = progress.videoTotal + progress.audioTotal;
      const allStreamsKnown = (!expectsVideo || progress.videoTotal > 0) && (!expectsAudio || progress.audioTotal > 0);
      if (allStreamsKnown && measuredTotal > 0) totalBytes = Math.max(measuredTotal, downloaded);
      else if (expectedTotal > 0) totalBytes = Math.max(totalBytes, measuredTotal);
      patch({ downloadedBytes: downloaded, totalBytes });
    };

    // 视频包含原音轨；另存音频复用这份临时文件。失败时等全部连接退出再清理。
    const inner = new AbortController();
    const forwardAbort = () => inner.abort();
    if (signal.aborted) inner.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
    const downloads: Promise<unknown>[] = [];
    try {
      if (downloadVideoSource && selected.video) {
        downloads.push(downloadMediaFile({
          label: "视频", sources: [selected.video], destination: videoTmp, headers, threads, signal: inner.signal,
          onBytes: (done, total) => {
            progress.videoDone = done;
            progress.videoTotal = total;
            reportProgress();
          },
        }));
      }
      if (selected.audio) {
        downloads.push(downloadMediaFile({
          label: "音频", sources: [selected.audio], destination: audioTmp, headers, threads, signal: inner.signal,
          onBytes: (done, total) => {
            progress.audioDone = done;
            progress.audioTotal = total;
            reportProgress();
          },
        }));
      }
      await Promise.all(downloads.map((download) => download.catch((error: unknown) => {
        inner.abort();
        throw error;
      })));
    } finally {
      await Promise.allSettled(downloads);
      signal.removeEventListener("abort", forwardAbort);
    }
    throwIfAborted(signal);
    if (downloadVideoSource && await fileSize(videoTmp) <= 0) throw new Error("视频流下载为空文件");
    if (selected.audio && await fileSize(audioTmp) <= 0) throw new Error("音频流下载为空文件");
  }

  const namingContext: NamingContext = {
    title, partTitle, bvid: task.bvid, cid: task.cid, page: task.page,
    qualityName: selected?.label ?? task.qualityName, upName,
  };
  let listFolder: string | null = null;
  let listIndex: number | null = null;
  if (settings.listFolder) {
    if (task.listTitle) {
      listFolder = task.listTitle;
      listIndex = task.listIndex ?? null;
    } else if (videoInfo && videoInfo.pages.length > 1) {
      listFolder = title;
      listIndex = task.page;
    }
  }
  const planFor = (extension: OutputExtension) => planOutputPath({
    downloadDir, namingTemplate: settings.namingTemplate, context: namingContext,
    extension, folder: listFolder, index: listIndex,
    fileNameBase: isExternalVideo ? task.bvid : undefined,
  });
  const resources = await prepareTaskResources({
    task, settings, aid: videoInfo?.aid ?? task.aid, duration, tmpDir, canEmbed: canMerge, signal,
  });
  throwIfAborted(signal);
  patch({ status: "merging" });

  // 完成前发布的文件全部登记；取消/保存失败时只回滚本次新建文件，保留可续传的源文件。
  const published = new Set<string>();
  const register = (file: { filePath: string }) => { published.add(file.filePath); };
  const savedFiles: SavedTaskFile[] = [];
  let mainFile: Omit<SavedTaskFile, "kind"> | null = null;
  let format: DownloadTask["format"] = task.format;
  let subtitleCount = 0;
  let videoFilePath: string | null = null;
  let audioFilePath: string | null = null;
  let resourceDir = planFor(".mp4").dir;
  let resourceName = planFor(".mp4").fileName;

  const saveMedia = async (source: string, extension: OutputExtension, silent = false) => {
    const plan = planFor(extension);
    if (silent) plan.fileName = "无声-" + plan.fileName;
    const file = await saveOutputFile(source, plan.dir, plan.fileName, signal);
    register(file);
    return file;
  };

  try {
    const audioEmbedded = Boolean(selected?.audioEmbedded);
    const hasAudio = Boolean(selected?.audio) || audioEmbedded;
    const audioKind = selected?.audioQuality?.kind;
    if (task.downloadVideo) {
      const wantMkv = resources.subtitles.length > 0 || Boolean(resources.danmakuSubtitle) ||
        (audioKind !== undefined && audioKind !== "aac");
      if (audioEmbedded) {
        // 单文件 MP4（如抖音）：画面与音轨已在一起，不做合并/分片
        mainFile = await saveMedia(videoTmp, ".mp4");
        format = "mp4";
        resourceName = mainFile.fileName;
      } else if (canMerge && wantMkv) {
        const merged = path.join(tmpDir, "merged.mkv");
        let mergedSuccessfully = false;
        try {
          await mergeDashToMkv({
            ffmpegPath: settings.ffmpegPath, videoPath: videoTmp, audioPath: hasAudio ? audioTmp : null,
            subtitles: [...resources.subtitles, ...(resources.danmakuSubtitle ? [resources.danmakuSubtitle] : [])],
            outputPath: merged, signal,
          });
          throwIfAborted(signal);
          mergedSuccessfully = true;
        } catch (error) {
          throwIfAborted(signal);
          warnings.push(resources.subtitles.length > 0 || resources.danmakuSubtitle
            ? "字幕/弹幕内嵌合并失败，未内嵌到视频" : "MKV 封装失败");
          console.warn("[worker] MKV 合并失败，尝试 MP4:", errorMessage(error));
        }
        // 失败的 ffmpeg 也可能留下半成品，只有明确成功才允许发布。
        if (mergedSuccessfully) {
          mainFile = await saveMedia(merged, ".mkv", !hasAudio);
          format = "mkv";
          subtitleCount = resources.subtitles.length;
        }
      }
      if (canMerge && !mainFile && !audioEmbedded) {
        const merged = path.join(tmpDir, "merged.mp4");
        let mergedSuccessfully = false;
        try {
          if (hasAudio) {
            await mergeDashToMp4({
              ffmpegPath: settings.ffmpegPath, videoPath: videoTmp, audioPath: audioTmp, outputPath: merged, signal,
            });
          } else {
            await remuxToContainer({ ffmpegPath: settings.ffmpegPath, inputPath: videoTmp, outputPath: merged, signal });
          }
          throwIfAborted(signal);
          mergedSuccessfully = true;
        } catch (error) {
          throwIfAborted(signal);
          console.warn("[worker] MP4 合并失败，分别保存音视频:", errorMessage(error));
        }
        if (mergedSuccessfully) {
          mainFile = await saveMedia(merged, ".mp4", !hasAudio);
          format = "mp4";
        }
      }
      if (!mainFile) {
        const plan = planFor(".mp4");
        if (!hasAudio) plan.fileName = "无声-" + plan.fileName;
        const base = path.parse(plan.fileName).name;
        mainFile = await saveOutputFile(videoTmp, plan.dir, base + ".video.m4s", signal);
        register(mainFile);
        videoFilePath = mainFile.filePath;
        if (hasAudio) {
          const audio = await saveOutputFile(audioTmp, plan.dir, base + ".audio.m4s", signal);
          register(audio);
          audioFilePath = audio.filePath;
          mainFile.fileSize += audio.fileSize;
        }
        format = "m4s";
        resourceName = plan.fileName;
        const reason = !settings.mergeWithFfmpeg ? "已在设置中关闭 ffmpeg 合并" :
          ffmpegAvailable ? "ffmpeg 合并失败" : "未检测到可用的 ffmpeg";
        warnings.push(reason + (hasAudio ? "，已分别保存音视频分片" : "，已保存视频分片"));
      } else {
        resourceName = mainFile.fileName;
      }
      resourceDir = path.dirname(mainFile.filePath);
    }

    if (task.saveAudio && selected?.audioEmbedded && isExternalVideo) {
      if (!ffmpegAvailable) {
        warnings.push("抖音独立音频提取需要可用的服务端 FFmpeg，已保留已下载的视频文件");
      } else {
        try {
          await extractAudioToM4a({
            ffmpegPath: settings.ffmpegPath,
            inputPath: videoTmp,
            outputPath: extractedAudioTmp,
            signal,
          });
          const plan = planFor(".m4a");
          const file = await saveResourceFile(extractedAudioTmp, plan.dir, plan.fileName, "audio", signal);
          register(file);
          savedFiles.push(file);
          audioFilePath = file.filePath;
          if (!mainFile) {
            mainFile = file;
            format = "m4a";
            resourceDir = path.dirname(file.filePath);
            resourceName = file.fileName;
          }
        } catch (error) {
          throwIfAborted(signal);
          warnings.push("独立音频保存失败：" + errorMessage(error));
        }
      }
    } else if (task.saveAudio && selected?.audio) {
      try {
        const prepared = await prepareAudioOutput({
          source: audioTmp, tmpDir, kind: audioKind, ffmpegAvailable, ffmpegPath: settings.ffmpegPath, signal,
        });
        const plan = planFor(("." + prepared.format) as OutputExtension);
        const file = await saveResourceFile(prepared.source, plan.dir, plan.fileName, "audio", signal);
        register(file);
        savedFiles.push(file);
        if (prepared.warning) warnings.push(prepared.warning);
        if (!mainFile) {
          mainFile = file;
          format = prepared.format;
          resourceDir = path.dirname(file.filePath);
          resourceName = file.fileName;
        }
      } catch (error) {
        throwIfAborted(signal);
        warnings.push("独立音频保存失败：" + errorMessage(error));
      }
    }

    const resourceResult = await resources.save(resourceDir, resourceName, register);
    savedFiles.push(...resourceResult.savedFiles);
    warnings.push(...resources.warnings);
    if (!mainFile && savedFiles.length > 0) {
      mainFile = savedFiles[0];
      format = path.extname(mainFile.fileName).slice(1) as DownloadTask["format"];
    }
    throwIfAborted(signal);
    if (!mainFile) throw new Error(["未能保存任何选中的资源", ...warnings].join("；"));
    await cleanupTaskTemp(downloadDir, task.id);
    throwIfAborted(signal);
    return {
      status: "completed", error: warnings.length ? warnings.join("；") : null,
      ...mainFile, format, videoFilePath, audioFilePath, savedFiles, subtitleCount,
      danmakuCount: resourceResult.danmakuCount, danmakuPath: resourceResult.danmakuPath,
      ...(selected ? {
        qn: selected.qn, qualityName: selected.label, codec: selected.codec,
        audioQualityId: selected.audioQuality?.id ?? 0, audioQualityName: selected.audioQuality?.label ?? "自动",
      } : {}),
    };
  } catch (error) {
    await Promise.all([...published].map((file) => fs.rm(file, { force: true }).catch(() => undefined)));
    throw error;
  }
}
