import { getTikTokVideo } from "@/server/tiktok/client";
import { apiOk, errorToResponse, HttpError, queryValue } from "@/server/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const input = queryValue(request, "input");
    if (!input?.trim()) throw new HttpError("缺少 input 参数", 400, "MISSING_INPUT");
    return apiOk(await getTikTokVideo(input.trim()));
  } catch (error) { return errorToResponse(error); }
}
