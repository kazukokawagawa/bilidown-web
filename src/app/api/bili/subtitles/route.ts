import type { SubtitleTrack } from "@/lib/types";
import { getVideoInfo } from "@/server/bili/client";
import { getVideoSubtitles } from "@/server/bili/subtitles";
import { apiOk, errorMessage, errorToResponse, HttpError, optionalQuery } from "@/server/http";
import { getCookie } from "@/server/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BVID_PATTERN = /^BV[0-9A-Za-z]{10}$/;

function parsePositiveInt(raw: string | null, code: string, message: string): number | null {
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) throw new HttpError(message, 400, code);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new HttpError(message, 400, code);
  return parsed;
}

function hasNumericStatus(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { status?: unknown };
  return typeof candidate.status === "number" && Number.isFinite(candidate.status);
}

/** GET /api/bili/subtitles?aid=&bvid=&cid= — 获取 B 站视频可用 CC/AI 字幕列表。 */
export async function GET(request: Request) {
  try {
    const cid = parsePositiveInt(optionalQuery(request, "cid"), "INVALID_CID", "缺少或非法的 cid 参数");
    if (cid === null) throw new HttpError("缺少或非法的 cid 参数", 400, "INVALID_CID");

    const aid = parsePositiveInt(optionalQuery(request, "aid"), "INVALID_AID", "aid 参数必须是正整数");
    const bvid = optionalQuery(request, "bvid");
    if (bvid !== null && !BVID_PATTERN.test(bvid)) {
      throw new HttpError("bvid 格式不正确", 400, "INVALID_BVID");
    }
    if (aid === null && bvid === null) {
      throw new HttpError("缺少视频标识（aid 或 bvid）", 400, "MISSING_VIDEO_ID");
    }

    const cookie = await getCookie();
    let tracks: SubtitleTrack[];
    try {
      let resolvedAid = aid ?? 0;
      if (resolvedAid <= 0) {
        const video = await getVideoInfo({ bvid: bvid! }, cookie);
        resolvedAid = video.aid;
        if (!Number.isInteger(resolvedAid) || resolvedAid <= 0) {
          throw new HttpError("未找到视频对应的 aid", 404, "VIDEO_NOT_FOUND");
        }
      }
      tracks = await getVideoSubtitles({
        aid: resolvedAid,
        cid,
        cookie,
        signal: request.signal,
        throwOnError: true,
      });
    } catch (error) {
      if (hasNumericStatus(error)) throw error;
      throw new HttpError(errorMessage(error), 502, "BILI_SUBTITLE_ERROR");
    }

    return apiOk({ tracks });
  } catch (error) {
    return errorToResponse(error);
  }
}
