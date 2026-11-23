import { getDouyinStreams } from "@/server/douyin/client";
import { apiOk, errorToResponse, HttpError, requireQuery } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/douyin/streams?awemeId=&qn= — 返回抖音多清晰度播放流。 */
export async function GET(request: Request) {
  try {
    const awemeId = requireQuery(request, "awemeId", "缺少 awemeId 参数");
    if (!/^\d{6,25}$/.test(awemeId)) throw new HttpError("awemeId 格式不正确", 400, "INVALID_AWEME_ID");
    const qnParam = new URL(request.url).searchParams.get("qn");
    const qn = qnParam === null ? undefined : Number(qnParam);
    if (qn !== undefined && (!Number.isInteger(qn) || qn < 0)) {
      throw new HttpError("qn 必须是非负整数", 400, "INVALID_QN");
    }
    const codecParam = new URL(request.url).searchParams.get("codec");
    const codec = codecParam === "avc" || codecParam === "hevc" || codecParam === "av1" ? codecParam : undefined;
    if (codecParam !== null && !codec) throw new HttpError("codec 参数不正确", 400, "INVALID_CODEC");
    const audioOnlyParam = new URL(request.url).searchParams.get("audioOnly");
    if (audioOnlyParam !== null && audioOnlyParam !== "0" && audioOnlyParam !== "1") {
      throw new HttpError("audioOnly 必须是 0 或 1", 400, "INVALID_AUDIO_ONLY");
    }
    const result = await getDouyinStreams(awemeId, qn, codec, audioOnlyParam === "1");
    return apiOk(result);
  } catch (error) {
    return errorToResponse(error);
  }
}
