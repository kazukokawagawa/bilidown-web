import { spawn } from "node:child_process";
import type { YtDlpInfo } from "@/lib/types";
import { runProcess } from "@/server/ffmpeg";

const CHECK_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 60_000;
const VIDEO_INFO_TIMEOUT_MS = 45_000;
const MAX_VIDEO_INFO_BYTES = 4 * 1024 * 1024;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const FORMAT_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
type CacheEntry = { checkedAt: number; info: YtDlpInfo };
const globalScope = globalThis as typeof globalThis & { __bilidownYtDlpCache?: Map<string, CacheEntry> };
const cache = (globalScope.__bilidownYtDlpCache ??= new Map<string, CacheEntry>());

export interface YoutubeQualityOption {
  height: number;
  label: string;
  /** Exact yt-dlp format ID or video+audio format IDs for this resolution. */
  formatId: string;
  requiresFfmpeg: boolean;
}

export interface YoutubeAudioOption {
  label: string;
  /** Exact audio-only format ID; this option is selected from native M4A/AAC streams. */
  formatId: string;
  ext: "m4a";
}

export interface YoutubeFormatInfo {
  videoId: string;
  title: string;
  author: string;
  thumbnail: string;
  qualities: YoutubeQualityOption[];
  audio: YoutubeAudioOption | null;
}

interface FormatCandidate {
  id: string;
  ext: string;
  height: number | null;
  vcodec: string;
  acodec: string;
  bitrate: number;
}

/** Detect the same configurable yt-dlp executable used by the YouTube download route. */
export function resolveYtDlpCommand(configuredPath: string | null | undefined): string {
  return configuredPath?.trim() || process.env.YT_DLP_PATH?.trim() || "yt-dlp";
}

export async function detectYtDlp(configuredPath: string | null | undefined): Promise<YtDlpInfo> {
  const command = resolveYtDlpCommand(configuredPath);
  const cached = cache.get(command);
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) return cached.info;

  let info: YtDlpInfo;
  try {
    const result = await runProcess(command, ["--version"], { timeoutMs: CHECK_TIMEOUT_MS });
    const version = result.stdout.trim().split(/\r?\n/, 1)[0];
    info = result.code === 0 && version
      ? { available: true, version, path: command }
      : { available: false, path: command };
  } catch {
    info = { available: false, path: command };
  }
  cache.set(command, { checkedAt: Date.now(), info });
  return info;
}

/**
 * Build one exact, audio-bearing MP4 selection per available resolution.
 * Prefer H.264 video and AAC audio for broad player compatibility.
 */
export function buildYoutubeQualityOptions(rawFormats: unknown[]): YoutubeQualityOption[] {
  const formats: FormatCandidate[] = rawFormats.flatMap((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    const raw = value as Record<string, unknown>;
    if (typeof raw.format_id !== "string" || !FORMAT_ID_PATTERN.test(raw.format_id)) return [];
    const height = typeof raw.height === "number" && Number.isInteger(raw.height) && raw.height > 0
      ? raw.height
      : null;
    const num = (candidate: unknown) => typeof candidate === "number" && Number.isFinite(candidate) ? candidate : 0;
    return [{
      id: raw.format_id,
      ext: typeof raw.ext === "string" ? raw.ext : "",
      height,
      vcodec: typeof raw.vcodec === "string" ? raw.vcodec : "",
      acodec: typeof raw.acodec === "string" ? raw.acodec : "",
      bitrate: Math.max(num(raw.tbr), num(raw.vbr), num(raw.abr)),
    }];
  });

  const audio = formats
    .filter((format) => format.ext === "m4a" && format.vcodec === "none" && format.acodec && format.acodec !== "none")
    .sort((left, right) => codecRank(right.acodec, "audio") - codecRank(left.acodec, "audio") || right.bitrate - left.bitrate)[0];
  const heights = [...new Set(formats
    .filter((format) => format.ext === "mp4" && format.height && format.vcodec && format.vcodec !== "none")
    .map((format) => format.height as number))].sort((left, right) => right - left);

  return heights.flatMap((height): YoutubeQualityOption[] => {
    const atHeight = formats.filter((format) => format.ext === "mp4" && format.height === height && format.vcodec && format.vcodec !== "none");
    const splitVideo = atHeight
      .filter((format) => format.acodec === "none")
      .sort((left, right) => codecRank(right.vcodec, "video") - codecRank(left.vcodec, "video") || right.bitrate - left.bitrate)[0];
    const combined = atHeight
      .filter((format) => format.acodec && format.acodec !== "none")
      .sort((left, right) => codecRank(right.vcodec, "video") - codecRank(left.vcodec, "video") || right.bitrate - left.bitrate)[0];

    if (splitVideo && audio) {
      return [{ height, label: `${height}p MP4`, formatId: `${splitVideo.id}+${audio.id}`, requiresFfmpeg: true }];
    }
    if (combined) {
      return [{
        height,
        label: `${height}p MP4`,
        formatId: combined.id,
        requiresFfmpeg: false,
      }];
    }
    return [];
  });
}

/** Prefer the highest-bitrate native M4A/AAC track so audio-only downloads need no re-encode. */
export function buildYoutubeAudioOption(rawFormats: unknown[]): YoutubeAudioOption | null {
  const candidates: FormatCandidate[] = rawFormats.flatMap((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    const raw = value as Record<string, unknown>;
    if (typeof raw.format_id !== "string" || !FORMAT_ID_PATTERN.test(raw.format_id)) return [];
    const num = (candidate: unknown) => typeof candidate === "number" && Number.isFinite(candidate) ? candidate : 0;
    return [{
      id: raw.format_id,
      ext: typeof raw.ext === "string" ? raw.ext : "",
      height: null,
      vcodec: typeof raw.vcodec === "string" ? raw.vcodec : "",
      acodec: typeof raw.acodec === "string" ? raw.acodec : "",
      bitrate: Math.max(num(raw.tbr), num(raw.vbr), num(raw.abr)),
    }];
  });
  const selected = candidates
    .filter((format) => format.ext === "m4a" && format.vcodec === "none" && format.acodec && format.acodec !== "none")
    .sort((left, right) => codecRank(right.acodec, "audio") - codecRank(left.acodec, "audio") || right.bitrate - left.bitrate)[0];
  if (!selected) return null;
  const bitrate = selected.bitrate > 0 ? ` · ${Math.round(selected.bitrate)} kb/s` : "";
  const codec = /^(mp4a|aac)/i.test(selected.acodec) ? "AAC" : selected.acodec;
  return {
    formatId: selected.id,
    ext: "m4a",
    label: `仅音频（M4A / ${codec}${bitrate}）`,
  };
}

function codecRank(codec: string, kind: "video" | "audio"): number {
  if (kind === "video") {
    if (/^(avc1|h264)/i.test(codec)) return 3;
    if (/^(hev1|hvc1|h265)/i.test(codec)) return 2;
    if (/^(av01|av1)/i.test(codec)) return 1;
  } else {
    if (/^(mp4a|aac)/i.test(codec)) return 2;
    if (/opus/i.test(codec)) return 1;
  }
  return 0;
}

/** Read yt-dlp's machine-readable format inventory with bounded output and time. */
export async function getYoutubeFormatInfo(
  configuredPath: string | null | undefined,
  videoId: string,
  signal?: AbortSignal,
): Promise<YoutubeFormatInfo> {
  if (!VIDEO_ID_PATTERN.test(videoId)) throw new Error("YouTube 视频链接无效");
  const command = resolveYtDlpCommand(configuredPath);
  const args = [
    "--ignore-config", "--no-playlist", "--no-warnings", "--no-progress", "--skip-download", "--dump-single-json", "--",
    `https://www.youtube.com/watch?v=${videoId}`,
  ];
  const output = await runBoundedProcess(command, args, signal);
  let raw: unknown;
  try {
    raw = JSON.parse(output);
  } catch {
    throw new Error("yt-dlp 返回的视频格式信息无法解析");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("yt-dlp 返回的视频格式信息无效");
  const record = raw as Record<string, unknown>;
  if (record.id !== videoId) throw new Error("yt-dlp 返回的视频 ID 与请求不一致");
  const formats = Array.isArray(record.formats) ? record.formats : [];
  const qualities = buildYoutubeQualityOptions(formats);
  return {
    videoId,
    title: typeof record.title === "string" && record.title.trim() ? record.title.trim() : `YouTube 视频 ${videoId}`,
    author: typeof record.uploader === "string" ? record.uploader : typeof record.channel === "string" ? record.channel : "",
    thumbnail: typeof record.thumbnail === "string" && record.thumbnail.trim()
      ? record.thumbnail
      : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    qualities,
    audio: buildYoutubeAudioOption(formats),
  };
}

function runBoundedProcess(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("操作已取消"));
      return;
    }

    let settled = false;
    let timedOut = false;
    let tooLarge = false;
    let stdoutBytes = 0;
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, VIDEO_INFO_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error: Error | null, result?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result ?? "");
    };
    const onAbort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_VIDEO_INFO_BYTES) {
        tooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8000);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      const detail = error.code === "ENOENT" ? "未检测到 yt-dlp" : `无法启动 yt-dlp：${error.message}`;
      finish(new Error(detail));
    });
    child.once("close", (code) => {
      if (signal?.aborted) return finish(new Error("操作已取消"));
      if (timedOut) return finish(new Error("yt-dlp 获取视频清晰度超时，请稍后重试"));
      if (tooLarge) return finish(new Error("yt-dlp 返回的格式信息超过安全上限"));
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).slice(-3).join("；");
        return finish(new Error(detail ? `yt-dlp 获取视频清晰度失败：${detail}` : `yt-dlp 获取视频清晰度失败（退出码 ${String(code)}）`));
      }
      finish(null, stdout);
    });
  });
}
