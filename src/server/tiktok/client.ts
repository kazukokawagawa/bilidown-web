import type { ParsedInput, StreamsResponse, VideoInfo, VideoResponse } from "@/lib/types";
import { HttpError } from "@/server/http";
import { extractTikTokUrl } from "@/lib/link-input";

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TIKTOK_HOSTS = ["tiktok.com", "tiktokv.com", "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "byteoversea.com", "ibytedtos.com"];
const VIDEO_ID = /^\d{6,30}$/;
type Dict = Record<string, unknown>;
interface TikTokRecord { id: string; desc?: string; createTime?: number; video?: Dict; author?: Dict; authorStats?: Dict; stats?: Dict }

function isDict(value: unknown): value is Dict { return !!value && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function count(value: unknown): number { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0; }
function allowedHost(host: string): boolean { const h = host.toLowerCase().replace(/\.$/, ""); return TIKTOK_HOSTS.some((domain) => h === domain || h.endsWith("." + domain)); }
function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try { const url = new URL(value); return url.protocol === "https:" && allowedHost(url.hostname) ? url.toString() : null; } catch { return null; }
}
function firstAllowedUrl(value: unknown, depth = 0): string | null {
  if (depth > 4) return null;
  const direct = safeHttpsUrl(value);
  if (direct) return direct;
  if (Array.isArray(value)) {
    for (const entry of value) { const url = firstAllowedUrl(entry, depth + 1); if (url) return url; }
    return null;
  }
  if (isDict(value)) {
    for (const key of ["UrlList", "urlList", "url_list", "url", "uri"]) {
      const url = firstAllowedUrl(value[key], depth + 1);
      if (url) return url;
    }
  }
  return null;
}
function findRecord(value: unknown, expected: string, depth = 0, seen = new Set<unknown>()): TikTokRecord | null {
  if (depth > 18 || !value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) { for (const entry of value) { const found = findRecord(entry, expected, depth + 1, seen); if (found) return found; } return null; }
  const obj = value as Dict;
  const id = text(obj.id) || text(obj.aweme_id);
  if ((!expected || id === expected) && isDict(obj.video) && (text(obj.desc) || text(obj.video.playAddr) || text(obj.video.downloadAddr))) return obj as unknown as TikTokRecord;
  for (const key of ["itemStruct", "ItemModule", "itemInfo", "itemModule", "item_list", "itemList", "videoData", "props", "defaultScope", "webapp.video-detail", "__DEFAULT_SCOPE__", "SIGI_STATE"]) {
    if (key in obj) { const found = findRecord(obj[key], expected, depth + 1, seen); if (found) return found; }
  }
  for (const child of Object.values(obj)) { const found = findRecord(child, expected, depth + 1, seen); if (found) return found; }
  return null;
}
function parseEmbeddedState(html: string): unknown {
  const patterns = [
    /<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i,
    /<script[^>]+id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (!match?.[1]) continue;
    try { return JSON.parse(match[1]); } catch { /* try the next known public page state */ }
  }
  return null;
}
async function resolvePage(input: string): Promise<{ url: URL; id: string }> {
  const directId = input.trim();
  if (VIDEO_ID.test(directId)) return { url: new URL("https://www.tiktok.com/@_/video/" + directId), id: directId };
  const shareUrl = extractTikTokUrl(input);
  if (!shareUrl) throw new HttpError("无法识别 TikTok 视频链接或作品 ID", 400, "INVALID_TIKTOK_URL");
  let current = new URL(shareUrl);
  for (let i = 0; i <= 5; i++) {
    const response = await fetch(current, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9" }, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location || i === 5) throw new HttpError("TikTok 短链跳转过多", 502, "TIKTOK_REDIRECT_LIMIT");
      const next = new URL(location, current);
      if (!allowedHost(next.hostname) || next.protocol !== "https:") throw new HttpError("TikTok 短链跳转到不受支持的地址", 502, "TIKTOK_REDIRECT_BLOCKED");
      current = next;
      continue;
    }
    if (!response.ok) throw new HttpError("TikTok 页面暂时无法访问（HTTP " + response.status + "）", 502, "TIKTOK_HTTP_ERROR");
    const id = /\/video\/(\d{6,30})/.exec(current.pathname)?.[1] ?? /[?&](?:item_id|share_item_id)=(\d{6,30})/.exec(current.search)?.[1];
    if (!id) throw new HttpError("链接未指向公开 TikTok 视频", 400, "TIKTOK_NOT_VIDEO");
    return { url: current, id };
  }
  throw new HttpError("无法解析 TikTok 短链", 502, "TIKTOK_REDIRECT_LIMIT");
}
async function loadRecord(id: string, url?: URL): Promise<TikTokRecord> {
  let page = url ?? (await resolvePage(id)).url;
  let response: Response | null = null;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    response = await fetch(page, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9" }, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(20_000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location || redirects === 5) throw new HttpError("TikTok 页面重定向过多", 502, "TIKTOK_REDIRECT_LIMIT");
    const next = new URL(location, page);
    if (next.protocol !== "https:" || !allowedHost(next.hostname)) throw new HttpError("TikTok 页面跳转到不受支持的主机", 502, "TIKTOK_REDIRECT_BLOCKED");
    page = next;
  }
  if (!response?.ok) throw new HttpError("TikTok 视频页面请求失败（HTTP " + String(response?.status ?? 502) + "）", 502, "TIKTOK_HTTP_ERROR");
  const html = await response.text();
  const record = findRecord(parseEmbeddedState(html), id);
  if (!record) throw new HttpError("未能从 TikTok 公开页面读取视频数据；该视频可能不可见或 TikTok 页面结构已变化", 502, "TIKTOK_NO_DATA");
  return record;
}
function mediaAddress(video: Dict): string | null {
  for (const candidate of [video.downloadAddr, video.playAddr]) {
    const safe = firstAllowedUrl(candidate);
    if (safe) return safe;
  }
  return null;
}
function recordToVideo(record: TikTokRecord, mediaUrl: string): VideoInfo {
  const video = record.video ?? {};
  const author = record.author ?? {};
  const stats = record.stats ?? {};
  const authorId = text(author.uniqueId) || text(author.unique_id) || text(author.id) || "";
  const cover = firstAllowedUrl(video.cover) ?? firstAllowedUrl(video.originCover) ?? firstAllowedUrl(video.dynamicCover) ?? "";
  const duration = count(video.duration);
  const id = record.id;
  const description = text(record.desc) || "TikTok video";
  return {
    source: "tiktok", bvid: id, aid: 0, title: description.split(/\r?\n/)[0].slice(0, 200) || "TikTok video", cover, desc: description,
    duration, pubdate: count(record.createTime), owner: { mid: 0, name: text(author.nickname) || (authorId ? "@" + authorId : "TikTok creator"), face: firstAllowedUrl(author.avatarLarger) ?? firstAllowedUrl(author.avatarMedium) ?? "", ...(authorId ? { url: "https://www.tiktok.com/@" + encodeURIComponent(authorId) } : {}) },
    stat: { view: count(stats.playCount), danmaku: 0, reply: count(stats.commentCount), favorite: count(stats.collectCount) || count(stats.diggCount), coin: 0, share: count(stats.shareCount), like: count(stats.diggCount) },
    pages: [{ cid: 0, page: 1, title: "", duration }], videos: 1, redirectUrl: "https://www.tiktok.com/@" + encodeURIComponent(authorId || "_") + "/video/" + id,
    collection: null, siteName: "TikTok", idLabel: "视频 ID", features: { video: true, audio: true, audioQuality: false, audioRequiresFfmpeg: true, subtitles: false, danmaku: false },
    preview: { kind: "video", url: mediaUrl },
  };
}
export async function getTikTokVideo(input: string): Promise<VideoResponse> {
  const resolved = await resolvePage(input);
  const record = await loadRecord(resolved.id, resolved.url);
  const media = mediaAddress(record.video ?? {});
  if (!media) throw new HttpError("TikTok 页面未提供可用的公开媒体地址", 422, "TIKTOK_NO_MEDIA");
  return { input: { type: "tiktok", tiktokId: resolved.id, url: resolved.url.toString() } as ParsedInput, video: recordToVideo(record, media) };
}
export async function getTikTokStreams(id: string): Promise<StreamsResponse> {
  const record = await loadRecord(id);
  const uri = mediaAddress(record.video ?? {});
  if (!uri) throw new HttpError("TikTok 页面未提供可用的视频流", 422, "TIKTOK_NO_MEDIA");
  const selected = { qn: 0, label: "原始画质", codec: "avc" as const, video: { url: uri, backupUrls: [] }, audioOnly: false, audioEmbedded: true };
  return { qualities: [{ qn: 0, label: "原始画质", codec: "avc", needsLogin: false }], audioQualities: [], selected };
}
export function buildTikTokMediaHeaders(): Record<string, string> { return { "User-Agent": USER_AGENT, Referer: "https://www.tiktok.com/" }; }
