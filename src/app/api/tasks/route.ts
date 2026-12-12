import type { CreateTaskInput, Codec, VideoSource } from "@/lib/types";
import { getTaskManager } from "@/server/download/manager";
import {
  apiOk,
  errorToResponse,
  HttpError,
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalString,
  readJsonBody,
  requireInteger,
  requireQuery,
  requireString,
} from "@/server/http";
import { getSettings } from "@/server/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CODECS: readonly Codec[] = ["avc", "hevc", "av1"];
const SOURCES: readonly VideoSource[] = ["bilibili", "douyin", "tiktok", "youtube", "twitter"];
const BVID_PATTERN = /^BV[0-9A-Za-z]{10}$/;
const AWEME_ID_PATTERN = /^\d{6,25}$/;
const TIKTOK_ID_PATTERN = /^\d{6,30}$/;
const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const TWITTER_ID_PATTERN = /^\d{1,25}$/;
const YOUTUBE_FORMAT_PATTERN = /^[A-Za-z0-9._-]{1,80}(?:\+[A-Za-z0-9._-]{1,80})?$/;
const MAX_SUBTITLE_LANGS = 100;
const MAX_SUBTITLE_LANG_LENGTH = 64;

function parseSubtitleLangs(
  source: Record<string, unknown>,
  enabled: boolean,
): string[] | null {
  const raw = source.subtitleLangs;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new HttpError("参数 subtitleLangs 必须是字符串数组", 400, "INVALID_BODY");
  }
  if (raw.length > MAX_SUBTITLE_LANGS) {
    throw new HttpError(`参数 subtitleLangs 最多允许 ${MAX_SUBTITLE_LANGS} 项`, 400, "INVALID_BODY");
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new HttpError("参数 subtitleLangs 中的每一项必须是字符串", 400, "INVALID_BODY");
    }
    if (/[\u0000-\u001f\u007f]/.test(item)) {
      throw new HttpError("参数 subtitleLangs 包含非法控制字符", 400, "INVALID_BODY");
    }
    const trimmed = item.trim();
    if (!trimmed) {
      throw new HttpError("参数 subtitleLangs 中的每一项不能为空", 400, "INVALID_BODY");
    }
    if (trimmed.length > MAX_SUBTITLE_LANG_LENGTH) {
      throw new HttpError(`参数 subtitleLangs 单项长度不能超过 ${MAX_SUBTITLE_LANG_LENGTH}`, 400, "INVALID_BODY");
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  if (!enabled) return null;
  if (normalized.length === 0) {
    throw new HttpError("请至少选择一条要下载的字幕", 400, "EMPTY_SUBTITLE_SELECTION");
  }
  return normalized;
}

/** GET /api/tasks — 任务列表（createdAt 倒序）。 */
export async function GET() {
  try {
    const tasks = await getTaskManager().list();
    return apiOk({ tasks });
  } catch (error) {
    return errorToResponse(error);
  }
}

/** POST /api/tasks — 创建并排队。body: CreateTaskInput */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const settings = await getSettings();

    const bvid = requireString(body, "bvid", "缺少作品编号", 32);
    const source = optionalEnum(body, "source", SOURCES, "bilibili");
    const isDouyin = source === "douyin";
    const isTikTok = source === "tiktok";
    const isYouTube = source === "youtube";
    const isTwitter = source === "twitter";
    if (isYouTube) {
      if (!YOUTUBE_ID_PATTERN.test(bvid)) throw new HttpError("YouTube 视频 ID 格式不正确", 400, "INVALID_BVID");
    } else if (isTwitter) {
      if (!TWITTER_ID_PATTERN.test(bvid)) throw new HttpError("X（Twitter）视频 ID 格式不正确", 400, "INVALID_BVID");
    } else if (isDouyin || isTikTok) {
      if (!(isDouyin ? AWEME_ID_PATTERN : TIKTOK_ID_PATTERN).test(bvid)) throw new HttpError((isDouyin ? "抖音" : "TikTok") + "作品 ID 格式不正确", 400, "INVALID_BVID");
    } else if (!BVID_PATTERN.test(bvid)) {
      throw new HttpError("bvid 格式不正确", 400, "INVALID_BVID");
    }
    // 抖音 / TikTok / YouTube / X 使用外部下载器；YouTube 可选视频、仅音频及输出容器。
    const isExternalVideo = isDouyin || isTikTok || isYouTube || isTwitter;
    const audioOnly = optionalBoolean(body, "audioOnly", false);
    const downloadVideo = optionalBoolean(body, "downloadVideo", !audioOnly);
    const saveAudio = optionalBoolean(body, "saveAudio", audioOnly);
    const saveSubtitles = isYouTube
      ? optionalBoolean(body, "saveSubtitles", false)
      : isExternalVideo
        ? false
        : optionalBoolean(body, "saveSubtitles", false);
    const subtitleLangs = parseSubtitleLangs(body, source === "bilibili" && saveSubtitles);
    const youtubeContainer: "mp4" | "mkv" = isYouTube
      ? optionalEnum(body, "youtubeContainer", ["mp4", "mkv"] as const, "mp4")
      : "mp4";
    const cid = isExternalVideo ? 0 : requireInteger(body, "cid", "缺少 cid", 1);
    const aid = isExternalVideo ? 0 : optionalInteger(body, "aid", 0, 0);
    const page = isExternalVideo ? 1 : optionalInteger(body, "page", 1, 1);
    const qn = isTwitter
      ? 0
      : isYouTube
        ? downloadVideo
          ? requireInteger(body, "qn", "缺少 YouTube 清晰度", 144, 4320)
          : optionalInteger(body, "qn", 0, 0, 4320)
        : isExternalVideo
          ? optionalInteger(body, "qn", 0, 0, 100000)
          : optionalInteger(body, "qn", settings.defaultQn, 1);
    const codec = optionalEnum(body, "codec", CODECS, settings.preferCodec);
    // 音频质量 id：0/缺省 = 自动（服务端下载时按权限选择最佳音轨）
    const audioQualityId = isExternalVideo ? 0 : optionalInteger(body, "audioQualityId", 0, 0, 100000);
    // YouTube 的标题由外部 yt-dlp 元数据提供；客户端版本不同或元数据竞争时，仍用 ID 兜底入队。
    const title = isYouTube || isTwitter
      ? optionalString(body, "title", undefined, 500) ?? (isTwitter ? `X 视频 ${bvid}` : `YouTube 视频 ${bvid}`)
      : requireString(body, "title", "缺少 title", 500);
    const partTitle = optionalString(body, "partTitle", title, 500) ?? title;
    const cover = optionalString(body, "cover", "", 2000) ?? "";
    const upName = optionalString(body, "upName", "", 200) ?? "";
    const qualityName = optionalString(body, "qualityName", isTwitter ? "最佳画质" : undefined, 100);
    const ytDlpFormatId = isYouTube ? requireString(body, "ytDlpFormatId", "缺少 YouTube 格式 ID", 170) : null;
    if (isYouTube && !YOUTUBE_FORMAT_PATTERN.test(ytDlpFormatId ?? "")) {
      throw new HttpError("YouTube 格式 ID 无效，请重新加载清晰度列表", 400, "INVALID_YOUTUBE_FORMAT");
    }
    if (isYouTube && (downloadVideo === saveAudio)) {
      throw new HttpError("YouTube 请选择视频或仅音频；两种模式不能同时开启", 400, "INVALID_YOUTUBE_SELECTION");
    }
    if (isTwitter && (!downloadVideo || saveAudio || audioOnly)) {
      throw new HttpError("X（Twitter）队列目前只支持下载视频", 400, "INVALID_TWITTER_SELECTION");
    }
    const embedSubtitles = isExternalVideo ? false : optionalBoolean(body, "embedSubtitles", settings.embedSubtitles);
    const embedDanmaku = isExternalVideo ? false : optionalBoolean(body, "embedDanmaku", settings.embedDanmaku);
    const saveDanmaku = isExternalVideo ? false : optionalBoolean(body, "saveDanmaku", settings.saveDanmaku);
    const listTitle = optionalString(body, "listTitle", undefined, 300) ?? null;
    const listIndex =
      body.listIndex === undefined || body.listIndex === null
        ? null
        : optionalInteger(body, "listIndex", 0, 1, 100000);
    const sourceUrl = isTwitter
      ? "https://x.com/i/status/" + bvid
      : optionalString(
        body,
        "sourceUrl",
        (isDouyin ? "https://www.douyin.com/video/" : isTikTok ? "https://www.tiktok.com/video/" : isYouTube ? "https://www.youtube.com/watch?v=" : "https://www.bilibili.com/video/") + bvid,
        2000,
      ) ?? "";

    const input: CreateTaskInput = {
      source,
      bvid,
      aid,
      cid,
      page,
      title,
      partTitle,
      cover,
      upName,
      qn,
      qualityName,
      ytDlpFormatId,
      youtubeContainer,
      codec,
      audioOnly,
      downloadVideo,
      saveAudio,
      saveSubtitles,
      subtitleLangs,
      audioQualityId,
      sourceUrl,
      embedSubtitles,
      listTitle,
      listIndex,
      embedDanmaku,
      saveDanmaku,
    };
    const task = await getTaskManager().create(input);
    return apiOk({ task }, 201);
  } catch (error) {
    return errorToResponse(error);
  }
}

/** DELETE /api/tasks?status=completed|error|all — 批量清理。 */
export async function DELETE(request: Request) {
  try {
    const status = requireQuery(request, "status", "缺少 status 参数（completed / error / all）");
    if (status !== "completed" && status !== "error" && status !== "all") {
      throw new HttpError("status 必须是 completed / error / all 之一", 400, "INVALID_STATUS");
    }
    const removed = await getTaskManager().clear(status);
    return apiOk({ removed });
  } catch (error) {
    return errorToResponse(error);
  }
}
