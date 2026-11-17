import { api } from "./api-client";
import { getDownloadSelection } from "./download-selection";
import type { DownloadTask, SavedTaskFile } from "./types";

/** 浏览器端保存/分享文件的通用助手（客户端组件使用）。 */

export interface TaskDownloadFile {
  key: string;
  kind: "video" | SavedTaskFile["kind"] | "file";
  label: string;
  fileName: string;
  fileSize: number | null;
  url: string;
}

/** m4s 也可能是独立音频，只有视频分片允许浏览器合并。 */
export function isSplitVideoTask(task: DownloadTask): boolean {
  return getDownloadSelection(task).downloadVideo && task.format === "m4s" && Boolean(task.videoFilePath || task.filePath);
}

export function hasSplitAudioPart(task: DownloadTask): boolean {
  if (!isSplitVideoTask(task)) return false;
  if (task.audioFilePath) return true;
  // 兼容尚未记录分片路径的旧任务；无声视频使用固定文件名前缀。
  return Boolean(task.fileName && /\.video\.m4s$/i.test(task.fileName) && !task.fileName.startsWith("无声-"));
}

function fileLabel(kind: TaskDownloadFile["kind"], fileName: string, split = false): string {
  const extension = fileName.split(".").pop()?.toUpperCase();
  if (kind === "video") return split ? "视频分片" : "视频";
  if (kind === "audio") return split ? "音频分片" : "独立音频";
  if (kind === "subtitle") return "字幕" + (extension ? " " + extension : "");
  if (kind === "danmaku") return "弹幕" + (extension ? " " + extension : "");
  return "文件";
}

/** 仅资源任务的主文件同时在 savedFiles 内，按保存路径去重。 */
export function getTaskDownloadFiles(task: DownloadTask): TaskDownloadFile[] {
  const files: TaskDownloadFile[] = [];
  const seenPaths = new Set<string>();
  const savedFiles = task.savedFiles ?? [];
  const split = isSplitVideoTask(task);
  const add = (filePath: string, file: TaskDownloadFile) => {
    if (seenPaths.has(filePath)) return;
    seenPaths.add(filePath);
    files.push(file);
  };

  if (task.filePath && task.fileName) {
    const saved = savedFiles.find((file) => file.filePath === task.filePath);
    const kind = saved?.kind ?? (
      task.format === "srt" ? "subtitle" :
      task.format === "xml" || task.format === "ass" ? "danmaku" :
      getDownloadSelection(task).downloadVideo ? "video" : "audio"
    );
    add(task.filePath, {
      key: "main", kind, label: fileLabel(kind, task.fileName, split),
      fileName: task.fileName, fileSize: saved?.fileSize ?? (split ? null : task.fileSize),
      url: api.tasks.fileUrl(task.id),
    });
  }
  savedFiles.forEach((file, index) => {
    add(file.filePath, {
      key: "saved-" + index, kind: file.kind, label: fileLabel(file.kind, file.fileName),
      fileName: file.fileName, fileSize: file.fileSize, url: api.tasks.savedFileUrl(task.id, index),
    });
  });
  if (hasSplitAudioPart(task)) {
    const filePath = task.audioFilePath ?? task.filePath?.replace(/\.video\.m4s$/i, ".audio.m4s");
    if (filePath) {
      const fileName = filePath.split(/[\\/]/).pop() || "audio.m4s";
      add(filePath, {
        key: "audio-part", kind: "audio", label: "音频分片", fileName, fileSize: null,
        url: api.tasks.partFileUrl(task.id, "audio"),
      });
    }
  }
  return files;
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 去掉最后一个扩展名（"a.b.mp4" -> "a.b"；没有扩展名时原样返回）。 */
export function fileBaseName(fileName: string): string {
  const trimmed = fileName.trim();
  const dot = trimmed.lastIndexOf(".");
  return dot > 0 ? trimmed.slice(0, dot) : trimmed;
}

/**
 * 优先用系统分享面板保存文件（手机端可“存储到文件/相册”或分享出去），
 * 不支持 Web Share 文件分享时回退为普通下载。
 * 注意：必须在用户点击手势内调用（navigator.share 需要用户激活）。
 */
export async function saveOrShareBlob(blob: Blob, fileName: string): Promise<"shared" | "downloaded"> {
  try {
    const file = new File([blob], fileName, { type: blob.type || "application/octet-stream" });
    if (typeof navigator !== "undefined" && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: fileName });
      return "shared";
    }
  } catch (error) {
    // 用户取消分享也走下载兜底，保证文件一定能保存下来
    if (error instanceof DOMException && error.name === "AbortError") return "shared";
  }
  downloadBlob(blob, fileName);
  return "downloaded";
}
