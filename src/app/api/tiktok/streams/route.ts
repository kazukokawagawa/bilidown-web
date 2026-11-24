import { getTikTokStreams } from "@/server/tiktok/client";
import { apiOk, errorToResponse, HttpError, requireQuery } from "@/server/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const videoId = requireQuery(request, "videoId", "缺少 videoId 参数");
    if (!/^\d{6,30}$/.test(videoId)) throw new HttpError("TikTok 视频 ID 格式不正确", 400, "INVALID_TIKTOK_ID");
    return apiOk(await getTikTokStreams(videoId));
  } catch (error) { return errorToResponse(error); }
}
