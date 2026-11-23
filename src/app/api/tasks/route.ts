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
const SOURCES: readonly VideoSource[] = ["bilibili", "douyin"];
const BVID_PATTERN = /^BV[0-9A-Za-z]{10}$/;
const AWEME_ID_PATTERN = /^\d{6,25}$/;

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
    if (isDouyin) {
      if (!AWEME_ID_PATTERN.test(bvid)) throw new HttpError("抖音作品 ID 格式不正确", 400, "INVALID_BVID");
    } else if (!BVID_PATTERN.test(bvid)) {
      throw new HttpError("bvid 格式不正确", 400, "INVALID_BVID");
    }
    // 抖音作品为单文件 MP4（含音轨），无分P/清晰度/独立音频/字幕弹幕概念，统一取默认值。
    const cid = isDouyin ? 0 : requireInteger(body, "cid", "缺少 cid", 1);
    const aid = isDouyin ? 0 : optionalInteger(body, "aid", 0, 0);
    const page = isDouyin ? 1 : optionalInteger(body, "page", 1, 1);
    const qn = isDouyin ? 0 : optionalInteger(body, "qn", settings.defaultQn, 1);
    const codec = isDouyin ? "avc" : optionalEnum(body, "codec", CODECS, settings.preferCodec);
    // 音频质量 id：0/缺省 = 自动（服务端下载时按权限选择最佳音轨）
    const audioQualityId = isDouyin ? 0 : optionalInteger(body, "audioQualityId", 0, 0, 100000);
    const title = requireString(body, "title", "缺少 title", 500);
    const partTitle = optionalString(body, "partTitle", title, 500) ?? title;
    const cover = optionalString(body, "cover", "", 2000) ?? "";
    const upName = optionalString(body, "upName", "", 200) ?? "";
    const qualityName = optionalString(body, "qualityName", undefined, 100);
    const audioOnly = isDouyin ? false : optionalBoolean(body, "audioOnly", false);
    const downloadVideo = optionalBoolean(body, "downloadVideo", !audioOnly);
    const saveAudio = isDouyin ? false : optionalBoolean(body, "saveAudio", audioOnly);
    const saveSubtitles = isDouyin ? false : optionalBoolean(body, "saveSubtitles", false);
    const embedSubtitles = isDouyin ? false : optionalBoolean(body, "embedSubtitles", settings.embedSubtitles);
    const embedDanmaku = isDouyin ? false : optionalBoolean(body, "embedDanmaku", settings.embedDanmaku);
    const saveDanmaku = isDouyin ? false : optionalBoolean(body, "saveDanmaku", settings.saveDanmaku);
    const listTitle = optionalString(body, "listTitle", undefined, 300) ?? null;
    const listIndex =
      body.listIndex === undefined || body.listIndex === null
        ? null
        : optionalInteger(body, "listIndex", 0, 1, 100000);
    const sourceUrl =
      optionalString(
        body,
        "sourceUrl",
        (isDouyin ? "https://www.douyin.com/video/" : "https://www.bilibili.com/video/") + bvid,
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
      codec,
      audioOnly,
      downloadVideo,
      saveAudio,
      saveSubtitles,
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
