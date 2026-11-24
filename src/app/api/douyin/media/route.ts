import { HttpError, errorToResponse, queryValue } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_HOSTS = [
  "douyinpic.com",
  "douyinstatic.com",
  "douyinvod.com",
  "byteimg.com",
  "bytecdn.cn",
  "snssdk.com",
  "douyin.com",
  "iesdouyin.com",
];

function isAllowedMediaUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    return ALLOWED_HOSTS.some((domain) => host === domain || host.endsWith("." + domain)) ? url : null;
  } catch {
    return null;
  }
}

/** Download one Douyin image or live-photo clip without relying on cross-origin `download`. */
export async function GET(request: Request) {
  try {
    const source = queryValue(request, "url");
    if (!source) throw new HttpError("缺少媒体地址", 400, "MISSING_MEDIA_URL");
    let url = isAllowedMediaUrl(source);
    if (!url) throw new HttpError("媒体地址不是受支持的抖音 CDN", 400, "INVALID_MEDIA_URL");

    let upstream: Response | null = null;
    for (let redirects = 0; redirects <= 4; redirects += 1) {
      upstream = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.douyin.com/" },
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(30_000),
      });
      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
      const location = upstream.headers.get("location");
      if (!location || redirects === 4) throw new HttpError("媒体 CDN 重定向过多", 502, "MEDIA_REDIRECT_LIMIT");
      const next = isAllowedMediaUrl(new URL(location, url).toString());
      if (!next) throw new HttpError("媒体 CDN 重定向到不受支持的主机", 502, "MEDIA_REDIRECT_BLOCKED");
      url = next;
    }

    if (!upstream?.ok || !upstream.body) {
      throw new HttpError("抖音媒体下载失败（HTTP " + String(upstream?.status ?? 502) + "）", 502, "MEDIA_FETCH_FAILED");
    }
    const contentType = upstream.headers.get("content-type")?.split(";")[0]?.toLowerCase() ?? "application/octet-stream";
    const pathExtension = url.pathname.toLowerCase().match(/\.(jpe?g|png|webp|heic|mp4)$/)?.[1];
    const mimeExtension: Record<string, string> = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/heic": "heic",
      "video/mp4": "mp4",
    };
    const extension = pathExtension ?? mimeExtension[contentType] ?? "bin";
    const requestedName = queryValue(request, "filename") ?? "douyin-media";
    const safeBase = requestedName.replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 100) || "douyin-media";
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${safeBase}.${extension}"; filename*=UTF-8''${encodeURIComponent(safeBase + "." + extension)}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
