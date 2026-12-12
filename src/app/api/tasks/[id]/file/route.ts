import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { getDownloadSelection } from "@/lib/download-selection";
import type { DownloadTask } from "@/lib/types";
import { getTaskManager } from "@/server/download/manager";
import { apiError, contentDisposition, errorToResponse, HttpError } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/tasks/[id]/file — 下载已完成文件（支持 Range）。
 * 通过 ?part=video|audio 可取服务端未合并时（format=m4s）单独保存的音视频分片；
 * 通过 ?file=<索引> 可下载该任务 savedFiles 中记录的独立资源，不接受文件路径。
 * 不传 part 时保持旧行为（下载任务主文件：合并结果或视频分片）。
 */

type PartKind = "video" | "audio";

interface ByteRange {
  start: number;
  end: number;
}

function contentTypeFor(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".m4a") return "audio/mp4";
  if (ext === ".flac") return "audio/flac";
  if (ext === ".m4s") return "application/octet-stream";
  if (ext === ".mkv") return "video/x-matroska";
  if (ext === ".webm") return "video/webm";
  if (ext === ".srt") return "application/x-subrip; charset=utf-8";
  if (ext === ".vtt") return "text/vtt; charset=utf-8";
  if (ext === ".xml") return "application/xml; charset=utf-8";
  if (ext === ".ass") return "text/x-ssa; charset=utf-8";
  return "application/octet-stream";
}

function parseByteRange(header: string, fileSize: number): ByteRange | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return "invalid";

  let start: number;
  let end: number;
  if (!startRaw) {
    const suffixLength = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return "invalid";
    start = Math.max(0, fileSize - suffixLength);
    end = fileSize - 1;
  } else {
    start = Number.parseInt(startRaw, 10);
    if (!Number.isFinite(start) || start < 0 || start >= fileSize) return "invalid";
    if (!endRaw) {
      end = fileSize - 1;
    } else {
      const parsedEnd = Number.parseInt(endRaw, 10);
      if (!Number.isFinite(parsedEnd)) return "invalid";
      end = Math.min(parsedEnd, fileSize - 1);
    }
  }
  if (end < start) return "invalid";
  return { start, end };
}

/** 旧任务的音频分片路径可由视频分片文件名推导（<base>.video.m4s -> <base>.audio.m4s）。 */
function deriveAudioPath(videoFilePath: string): string | null {
  if (!/\.video\.m4s$/i.test(videoFilePath)) return null;
  return videoFilePath.replace(/\.video\.m4s$/i, ".audio.m4s");
}

function resolvePart(task: DownloadTask, part: PartKind): { filePath: string; fileName: string } {
  if (!getDownloadSelection(task).downloadVideo || task.format !== "m4s") {
    throw new HttpError("该任务没有可单独下载的音视频分片", 404, "TASK_PART_NOT_AVAILABLE");
  }
  if (part === "video") {
    const filePath = task.videoFilePath ?? (task.format === "m4s" ? task.filePath : null);
    if (!filePath) throw new HttpError("该任务没有可单独下载的视频分片", 404, "TASK_PART_NOT_AVAILABLE");
    return { filePath, fileName: path.basename(filePath) };
  }

  const filePath = task.audioFilePath ?? (task.filePath ? deriveAudioPath(task.filePath) : null);
  if (!filePath) throw new HttpError("该任务没有可单独下载的音频分片", 404, "TASK_PART_NOT_AVAILABLE");
  return { filePath, fileName: path.basename(filePath) };
}

function resolveFile(task: DownloadTask, part: PartKind | null, file: string | null): { filePath: string; fileName: string } {
  if (file !== null) {
    if (part !== null || !/^(0|[1-9]\d*)$/.test(file) || !Number.isSafeInteger(Number(file))) {
      throw new HttpError("file 必须是有效文件索引，且不能与 part 同时使用", 400, "INVALID_FILE");
    }
    const savedFile = task.savedFiles?.[Number(file)];
    if (!savedFile) throw new HttpError("该任务没有此文件", 404, "TASK_FILE_NOT_FOUND");
    return { filePath: savedFile.filePath, fileName: savedFile.fileName };
  }
  if (part) return resolvePart(task, part);
  if (!task.filePath || !task.fileName) throw new HttpError("任务尚未生成文件", 404, "TASK_FILE_NOT_READY");
  return { filePath: task.filePath, fileName: task.fileName };
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const task = await getTaskManager().get(id);
    if (!task) throw new HttpError("任务不存在或已被删除", 404, "TASK_NOT_FOUND");

    const params = new URL(request.url).searchParams;
    const partParam = params.get("part");
    if (partParam !== null && partParam !== "video" && partParam !== "audio") {
      throw new HttpError("part 必须是 video / audio 之一", 400, "INVALID_PART");
    }
    const resolved = resolveFile(task, partParam as PartKind | null, params.get("file"));

    let fileSize: number;
    try {
      const stat = await fs.stat(resolved.filePath);
      if (!stat.isFile()) throw new Error("不是文件");
      fileSize = stat.size;
    } catch {
      throw new HttpError("文件不存在或已被移动", 404, "TASK_FILE_MISSING");
    }

    const headers: Record<string, string> = {
      "Content-Type": contentTypeFor(resolved.fileName),
      "Content-Disposition": contentDisposition(resolved.fileName),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };

    const rangeHeader = request.headers.get("range");
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, fileSize);
      if (range === "invalid") {
        return apiError("请求的 Range 不合法", 416, "INVALID_RANGE");
      }
      const chunkSize = range.end - range.start + 1;
      headers["Content-Range"] = "bytes " + range.start + "-" + range.end + "/" + fileSize;
      headers["Content-Length"] = String(chunkSize);
      const stream = createReadStream(resolved.filePath, { start: range.start, end: range.end });
      return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
        status: 206,
        headers,
      });
    }

    headers["Content-Length"] = String(fileSize);
    const stream = createReadStream(resolved.filePath);
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
      status: 200,
      headers,
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
