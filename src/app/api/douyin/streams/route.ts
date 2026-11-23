import { getDouyinStreams } from "@/server/douyin/client";
import { apiOk, errorToResponse, HttpError, requireQuery } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/douyin/streams?awemeId= — 返回单文件 MP4 播放流（含音轨，无水印）。 */
export async function GET(request: Request) {
  try {
    const awemeId = requireQuery(request, "awemeId", "缺少 awemeId 参数");
    if (!/^\d{6,25}$/.test(awemeId)) throw new HttpError("awemeId 格式不正确", 400, "INVALID_AWEME_ID");
    const result = await getDouyinStreams(awemeId);
    return apiOk(result);
  } catch (error) {
    return errorToResponse(error);
  }
}
