import { apiOk, errorToResponse, HttpError, queryValue } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/youtube/video?id= — official YouTube oEmbed metadata only. */
export async function GET(request: Request) {
  try {
    const id = queryValue(request, "id")?.trim() ?? "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new HttpError("YouTube 视频链接无效", 400, "INVALID_YOUTUBE_URL");

    const canonicalUrl = `https://www.youtube.com/watch?v=${id}`;
    const fallback = {
      id,
      url: canonicalUrl,
      title: `YouTube 视频 ${id}`,
      author: "",
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    };

    try {
      const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
        cache: "no-store",
      });
      if (!response.ok) {
        console.warn(`[api] YouTube oEmbed returned HTTP ${response.status} for ${id}`);
        return apiOk(fallback);
      }

      const data = await response.json() as { title?: unknown; author_name?: unknown; thumbnail_url?: unknown };
      return apiOk({
        ...fallback,
        title: typeof data.title === "string" ? data.title : fallback.title,
        author: typeof data.author_name === "string" ? data.author_name : "",
        thumbnail: typeof data.thumbnail_url === "string" ? data.thumbnail_url : fallback.thumbnail,
      });
    } catch (error) {
      // oEmbed is optional metadata. A transient upstream reset must not break the
      // preview: the browser can still load YouTube's embed and thumbnail directly.
      console.warn(`[api] YouTube oEmbed unavailable for ${id}:`, error);
      return apiOk(fallback);
    }
  } catch (error) {
    return errorToResponse(error);
  }
}
