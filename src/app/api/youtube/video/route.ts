import { apiOk, errorToResponse, HttpError, queryValue } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/youtube/video?id= — official YouTube oEmbed metadata only. */
export async function GET(request: Request) {
  try {
    const id = queryValue(request, "id")?.trim() ?? "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new HttpError("YouTube 视频链接无效", 400, "INVALID_YOUTUBE_URL");
    const canonicalUrl = `https://www.youtube.com/watch?v=${id}`;
    const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!response.ok) throw new HttpError("YouTube 暂时无法提供该视频信息", 502, "YOUTUBE_METADATA_UNAVAILABLE");
    const data = await response.json() as { title?: unknown; author_name?: unknown; thumbnail_url?: unknown; html?: unknown };
    return apiOk({
      id,
      url: canonicalUrl,
      title: typeof data.title === "string" ? data.title : `YouTube ${id}`,
      author: typeof data.author_name === "string" ? data.author_name : "",
      thumbnail: typeof data.thumbnail_url === "string" ? data.thumbnail_url : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
