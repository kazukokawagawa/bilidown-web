import { getDouyinVideo } from "@/server/douyin/client";
import { apiOk, errorToResponse, HttpError, queryValue } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/douyin/video?input= — 解析抖音分享链接/作品 ID，返回与 B 站一致的 VideoResponse。 */
export async function GET(request: Request) {
  try {
    const input = queryValue(request, "input");
    if (!input || !input.trim()) throw new HttpError("缺少 input 参数", 400, "MISSING_INPUT");
    const result = await getDouyinVideo(input.trim());
    return apiOk(result);
  } catch (error) {
    return errorToResponse(error);
  }
}
