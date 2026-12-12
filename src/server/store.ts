import type { Codec, DownloadTask, SavedTaskFile, TaskStatus, VideoSource } from "@/lib/types";
import { getDownloadSelection, hasDownloadSelection } from "@/lib/download-selection";

import { readJsonFile, TASKS_FILE, writeJsonAtomic } from "./paths";

/**
 * data/tasks.json 任务持久化。
 * - 原子写（临时文件 + rename）
 * - 防抖写入（默认 300ms），减少进度更新时的磁盘压力
 * - 读取时做宽松规整，损坏的任务条目直接丢弃
 */

const VALID_STATUSES: ReadonlyArray<TaskStatus> = [
  "queued",
  "downloading",
  "merging",
  "completed",
  "error",
  "paused",
  "cancelled",
];
const VALID_CODECS: ReadonlyArray<Codec> = ["avc", "hevc", "av1"];
const VALID_FORMATS: ReadonlyArray<DownloadTask["format"]> = ["mp4", "m4a", "m4s", "mkv", "webm", "flac", "srt", "xml", "ass"];

interface StoreState {
  timer: ReturnType<typeof setTimeout> | null;
  pending: DownloadTask[] | null;
  writing: Promise<void>;
}

const globalScope = globalThis as unknown as { __bilidownTaskStore?: StoreState };
const state: StoreState = (globalScope.__bilidownTaskStore ??= {
  timer: null,
  pending: null,
  writing: Promise.resolve(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** 规整音频质量 id：非负整数，缺失/非法回退 0（自动）。 */
function audioQualityId(value: unknown): number {
  const id = num(value, 0);
  return Number.isInteger(id) && id >= 0 ? id : 0;
}

function normalizeSavedFiles(raw: unknown): SavedTaskFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((file): SavedTaskFile[] => {
    if (!isRecord(file) || !["audio", "subtitle", "danmaku"].includes(String(file.kind))) return [];
    if (!nullableStr(file.filePath) || !nullableStr(file.fileName)) return [];
    return [{
      kind: file.kind as SavedTaskFile["kind"],
      filePath: file.filePath as string,
      fileName: file.fileName as string,
      fileSize: Math.max(0, num(file.fileSize, 0)),
    }];
  });
}

function normalizeSubtitleLangSelection(raw: unknown, enabled: boolean): string[] | null {
  if (!enabled || !Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    if (/[\u0000-\u001f\u007f]/.test(item)) continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 64 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= 100) break;
  }
  return result.length > 0 ? result : null;
}

/** 把磁盘上的任意条目规整成 DownloadTask；缺少关键字段的条目返回 null。 */
export function normalizeTask(raw: unknown): DownloadTask | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "";
  const bvid = typeof raw.bvid === "string" && raw.bvid.trim() ? raw.bvid.trim() : "";
  // 抖音任务没有分P与弹幕 cid（为 0），不能按 B 站规则要求 cid > 0。
  const source: VideoSource = raw.source === "twitter" ? "twitter" : raw.source === "youtube" ? "youtube" : raw.source === "douyin" ? "douyin" : raw.source === "tiktok" ? "tiktok" : "bilibili";
  const isYouTube = source === "youtube";
  const isTwitter = source === "twitter";
  const isDouyin = source === "douyin";
  const isTikTok = source === "tiktok";
  const isExternalVideo = isYouTube || isTwitter || isDouyin || isTikTok;
  const cid = Math.max(0, Math.trunc(num(raw.cid, 0)));
  if (!id || !bvid || (!isExternalVideo && cid <= 0)) return null;
  if (isYouTube && !/^[A-Za-z0-9_-]{11}$/.test(bvid)) return null;
  if (isTwitter && !/^\d{1,25}$/.test(bvid)) return null;

  const codec = VALID_CODECS.includes(raw.codec as Codec) ? (raw.codec as Codec) : "avc";
  const status = VALID_STATUSES.includes(raw.status as TaskStatus) ? (raw.status as TaskStatus) : "error";
  const format = VALID_FORMATS.includes(raw.format as DownloadTask["format"])
    ? (raw.format as DownloadTask["format"])
    : "mp4";
  const createdAt = num(raw.createdAt, Date.now());
  const selection = getDownloadSelection({
    audioOnly: raw.audioOnly === true,
    downloadVideo: typeof raw.downloadVideo === "boolean" ? raw.downloadVideo : undefined,
    saveAudio: typeof raw.saveAudio === "boolean" ? raw.saveAudio : undefined,
    saveSubtitles: raw.saveSubtitles === true,
    saveDanmaku: raw.saveDanmaku === true,
  });
  if (!hasDownloadSelection(selection)) return null;

  return {
    id,
    source,
    bvid,
    aid: num(raw.aid, 0),
    cid,
    page: Math.max(1, Math.trunc(num(raw.page, 1))),
    title: str(raw.title, bvid),
    partTitle: str(raw.partTitle, str(raw.title, bvid)),
    cover: str(raw.cover, ""),
    upName: str(raw.upName, ""),
    qn: num(raw.qn, 16),
    qualityName: str(raw.qualityName, ""),
    ytDlpFormatId: typeof raw.ytDlpFormatId === "string" && /^[A-Za-z0-9._-]{1,80}(?:\+[A-Za-z0-9._-]{1,80})?$/.test(raw.ytDlpFormatId)
      ? raw.ytDlpFormatId
      : null,
    youtubeContainer: raw.youtubeContainer === "mkv" ? "mkv" : "mp4",
    audioQualityId: audioQualityId(raw.audioQualityId),
    audioQualityName: str(raw.audioQualityName, ""),
    codec,
    format,
    status,
    progress: Math.min(100, Math.max(0, num(raw.progress, 0))),
    downloadedBytes: Math.max(0, num(raw.downloadedBytes, 0)),
    totalBytes: Math.max(0, num(raw.totalBytes, 0)),
    speed: Math.max(0, num(raw.speed, 0)),
    filePath: nullableStr(raw.filePath),
    fileName: nullableStr(raw.fileName),
    fileSize: raw.fileSize === null || raw.fileSize === undefined ? null : num(raw.fileSize, 0),
    videoFilePath: nullableStr(raw.videoFilePath),
    audioFilePath: nullableStr(raw.audioFilePath),
    error: nullableStr(raw.error),
    createdAt,
    updatedAt: num(raw.updatedAt, createdAt),
    startedAt: nullableNum(raw.startedAt),
    finishedAt: nullableNum(raw.finishedAt),
    sourceUrl: str(
      raw.sourceUrl,
      isDouyin ? "https://www.douyin.com/video/" + bvid : isTikTok ? "https://www.tiktok.com/video/" + bvid : isYouTube ? "https://www.youtube.com/watch?v=" + bvid : isTwitter ? "https://x.com/i/status/" + bvid : "https://www.bilibili.com/video/" + bvid,
    ),
    ...selection,
    audioOnly: !selection.downloadVideo && selection.saveAudio,
    savedFiles: normalizeSavedFiles(raw.savedFiles),
    embedSubtitles: selection.downloadVideo && raw.embedSubtitles === true,
    subtitleLangs: normalizeSubtitleLangSelection(raw.subtitleLangs, selection.saveSubtitles && source === "bilibili"),
    subtitleCount: Math.max(0, Math.trunc(num(raw.subtitleCount, 0))),
    listTitle: nullableStr(raw.listTitle),
    listIndex: (() => {
      const index = num(raw.listIndex, 0);
      return index > 0 ? Math.trunc(index) : null;
    })(),
    embedDanmaku: selection.downloadVideo && raw.embedDanmaku === true,
    danmakuCount: Math.max(0, Math.trunc(num(raw.danmakuCount, 0))),
    danmakuPath: nullableStr(raw.danmakuPath),
  };
}

export async function loadTasksFromDisk(): Promise<DownloadTask[]> {
  const raw = await readJsonFile<unknown>(TASKS_FILE).catch((error: unknown) => {
    console.error("[store] 读取 tasks.json 失败:", error);
    return null;
  });
  let list: unknown[] = [];
  if (Array.isArray(raw)) list = raw;
  else if (isRecord(raw) && Array.isArray(raw.tasks)) list = raw.tasks;
  const tasks: DownloadTask[] = [];
  for (const item of list) {
    const task = normalizeTask(item);
    if (task) tasks.push(task);
  }
  return tasks;
}

async function writeSnapshot(tasks: DownloadTask[]): Promise<void> {
  const payload = { version: 1, tasks };
  state.writing = state.writing
    .then(() => writeJsonAtomic(TASKS_FILE, payload))
    .catch((error: unknown) => {
      console.error("[store] 写入 tasks.json 失败:", error);
    });
  await state.writing;
}

/** 防抖保存任务列表；管理器在进度更新时调用。 */
export function saveTasksDebounced(tasks: DownloadTask[], delayMs = 300): void {
  state.pending = tasks.map((task) => ({ ...task }));
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushTasks();
  }, delayMs);
}

/** 立即落盘（导出/关闭前可调用）。 */
export async function flushTasks(): Promise<void> {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const pending = state.pending;
  state.pending = null;
  if (!pending) return;
  await writeSnapshot(pending);
}
