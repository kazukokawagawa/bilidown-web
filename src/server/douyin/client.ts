import { extractDouyinUrl } from "@/lib/link-input";
import type {
  ParsedInput,
  StreamsResponse,
  VideoInfo,
  VideoPage,
} from "@/lib/types";

import { HttpError } from "../http";

/**
 * 抖音解析客户端（服务端专用）。
 *
 * 抖音网页接口需要 a_bogus / X-Bogus 签名与风控 Cookie，直接请求
 * `/aweme/v1/web/aweme/detail/` 会返回 403（ArgusSecurityPlugin）。
 * 这里走仍在开放的 H5 分享页链路：
 *
 *   分享短链 → 302 重定向 → aweme_id → iesdouyin 分享页
 *   → HTML 内联的 _ROUTER_DATA → item_list[0] → 播放/封面/作者
 *
 * 分享页会在未携带 ttwid 时返回「无数据」的骨架页面，因此首次请求先用
 * ttwid 注册接口拿一个匿名 Cookie 并缓存，失败时刷新一次重试。
 * 播放地址使用 `play`（无水印）而不是页面里的 `playwm`。
 */

const MOBILE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const REFERER = "https://www.douyin.com/?is_from_mobile_home=1&recommend=1";
const TTWID_REGISTER_URL = "https://ttwid.bytedance.com/ttwid/union/register/";
const SHARE_PAGE_URL = "https://www.iesdouyin.com/share/video/";
const PLAY_URL = "https://www.douyin.com/aweme/v1/play/";
const REQUEST_TIMEOUT_MS = 15000;
const SIZE_PROBE_TIMEOUT_MS = 5000;
/** 匿名 ttwid 有效期约 1 年，这里保守缓存 6 小时。 */
const TTWID_TTL_MS = 6 * 60 * 60 * 1000;
/** 抖音作品 id 是 19 位数字（历史作品可能更短）。 */
const AWEME_ID_PATTERN = /^\d{6,25}$/;

let ttwidCache: { value: string; at: number } | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** 从头像/封面这类 { url_list } 结构里取第一张可用图片。 */
function firstImageUrl(value: unknown): string {
  if (!isRecord(value)) return "";
  const list = value.url_list;
  if (!Array.isArray(list)) return "";
  for (const item of list) {
    if (typeof item === "string" && item) return item;
  }
  return "";
}

function parseAwemeId(value: string): string | null {
  return AWEME_ID_PATTERN.test(value) ? value : null;
}

/** 从抖音链接中提取作品 id（视频/图集分享页、modal_id 查询参数等）。 */
export function awemeIdFromUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  for (const segment of segments) {
    const id = parseAwemeId(segment);
    if (id) return id;
  }
  for (const key of ["modal_id", "aweme_id", "vid", "item_id"]) {
    const id = parseAwemeId(url.searchParams.get(key) ?? "");
    if (id) return id;
  }
  return null;
}

async function raiseForStatus(response: Response, action: string): Promise<void> {
  if (response.ok) return;
  if (response.status === 404) {
    throw new HttpError("抖音作品不存在或已被删除", 404, "DOUYIN_NOT_FOUND");
  }
  if (response.status === 403) {
    throw new HttpError("抖音拒绝了本次解析请求，请稍后重试", 502, "DOUYIN_FORBIDDEN");
  }
  throw new HttpError("抖音" + action + "失败（HTTP " + String(response.status) + "）", 502, "DOUYIN_HTTP_ERROR");
}

/* ------------------------------------------------------------------ ttwid */

async function registerTtwid(): Promise<string> {
  const response = await fetch(TTWID_REGISTER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": MOBILE_USER_AGENT,
    },
    body: JSON.stringify({
      region: "cn",
      aid: 1768,
      needFid: false,
      service: "www.ixigua.com",
      migrate_info: { ticket: "", source: "node" },
      cbUrlProtocol: "https",
      union: true,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new HttpError("获取抖音访客标识失败", 502, "DOUYIN_TTWID_ERROR");
  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const match = /(?:^|[;\s])ttwid=([^;]+)/.exec(cookie);
    if (match) return decodeURIComponent(match[1]);
  }
  throw new HttpError("获取抖音访客标识失败", 502, "DOUYIN_TTWID_ERROR");
}

async function getTtwid(forceRefresh = false): Promise<string> {
  if (!forceRefresh && ttwidCache && Date.now() - ttwidCache.at < TTWID_TTL_MS) {
    return ttwidCache.value;
  }
  const value = await registerTtwid();
  ttwidCache = { value, at: Date.now() };
  return value;
}

/* ----------------------------------------------------------------- 输入解析 */

/** 短链重定向只允许停留在抖音域名内，避免被构造链接带到任意地址（SSRF）。 */
function isDouyinHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "douyin.com" ||
    host.endsWith(".douyin.com") ||
    host === "iesdouyin.com" ||
    host.endsWith(".iesdouyin.com")
  );
}

/** 跟随短链重定向，直到拿到带作品 id 的地址（抖音短链最多 3~5 跳）。 */
async function resolveShareUrl(url: string): Promise<string> {
  let current = url;
  for (let hop = 0; hop < 6; hop += 1) {
    const response = await fetch(current, {
      redirect: "manual",
      headers: {
        "User-Agent": MOBILE_USER_AGENT,
        Referer: REFERER,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    if (!location) {
      await raiseForStatus(response, "短链解析");
      return current;
    }
    const next = new URL(location, current);
    if (!isDouyinHost(next.hostname)) return current;
    current = next.toString();
    if (awemeIdFromUrl(current)) return current;
  }
  return current;
}

/** 接受分享文案、抖音链接或纯数字作品 id，返回规范化的作品 id。 */
export async function resolveAwemeId(input: string): Promise<string> {
  const text = (input ?? "").trim();
  if (!text) throw new HttpError("请输入抖音分享链接或作品 ID", 400, "MISSING_INPUT");

  const bareId = parseAwemeId(text);
  if (bareId) return bareId;

  const url = extractDouyinUrl(text);
  if (!url) throw new HttpError("无法识别抖音链接", 400, "INVALID_DOUYIN_URL");

  const directId = awemeIdFromUrl(url);
  if (directId) return directId;

  const finalUrl = await resolveShareUrl(url);
  const resolvedId = awemeIdFromUrl(finalUrl);
  if (!resolvedId) {
    throw new HttpError("无法从链接中解析出抖音作品 ID，请确认链接有效", 400, "INVALID_DOUYIN_URL");
  }
  return resolvedId;
}

/* -------------------------------------------------------------- 分享页数据 */

interface DouyinItem {
  aweme_id?: string;
  desc?: string;
  create_time?: number;
  author?: {
    uid?: string;
    sec_uid?: string;
    nickname?: string;
    unique_id?: string;
    avatar_thumb?: unknown;
    avatar_medium?: unknown;
  };
  video?: {
    play_addr?: { uri?: string; url_list?: unknown };
    cover?: unknown;
    origin_cover?: unknown;
    duration?: number;
    width?: number;
    height?: number;
    ratio?: string;
  };
  images?: Array<{ url_list?: unknown }>;
  text_extra?: Array<{ hashtag_name?: string }>;
  statistics?: {
    play_count?: number;
    digg_count?: number;
    comment_count?: number;
    share_count?: number;
    collect_count?: number;
  };
}

/** 从分享页 HTML 中提取内联的 _ROUTER_DATA JSON。 */
function extractRouterData(html: string): Record<string, unknown> | null {
  const marker = html.indexOf("_ROUTER_DATA");
  if (marker < 0) return null;
  const start = html.indexOf("=", marker) + 1;
  const end = html.indexOf("</script>", start);
  if (start <= 0 || end < 0) return null;
  const raw = html
    .slice(start, end)
    .trim()
    .replace(/;\s*$/, "");
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pickItem(routerData: Record<string, unknown>): DouyinItem | null {
  const loaderData = routerData.loaderData;
  if (!isRecord(loaderData)) return null;
  for (const value of Object.values(loaderData)) {
    if (!isRecord(value)) continue;
    const info = value.videoInfoRes;
    if (!isRecord(info)) continue;
    const list = info.item_list;
    if (Array.isArray(list) && isRecord(list[0])) return list[0] as DouyinItem;
  }
  return null;
}

async function fetchShareItem(awemeId: string, ttwid: string): Promise<DouyinItem | null> {
  const response = await fetch(SHARE_PAGE_URL + awemeId + "/", {
    headers: {
      "User-Agent": MOBILE_USER_AGENT,
      Referer: REFERER,
      Cookie: "ttwid=" + encodeURIComponent(ttwid),
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await raiseForStatus(response, "分享页请求");
  const html = await response.text();
  const routerData = extractRouterData(html);
  return routerData ? pickItem(routerData) : null;
}

/** 获取作品详情；ttwid 失效（返回骨架页）时刷新一次重试。 */
export async function getDouyinItem(awemeId: string): Promise<DouyinItem> {
  let item = await fetchShareItem(awemeId, await getTtwid());
  if (!item) item = await fetchShareItem(awemeId, await getTtwid(true));
  if (!item) {
    throw new HttpError(
      "抖音未返回作品数据，可能是私密作品、已被删除或触发风控，请稍后重试",
      502,
      "DOUYIN_NO_DATA",
    );
  }
  return item;
}

/* ----------------------------------------------------------------- 数据映射 */

/** 选取无水印播放地址；play_addr.uri 是稳定的视频标识，ratio 由调用方指定。 */
function playUriOf(item: DouyinItem): string {
  const playAddr = item.video?.play_addr;
  if (!isRecord(playAddr)) return "";
  const uri = strOr(playAddr.uri, "");
  if (uri) return uri;
  // 兼容只有 url_list 的旧数据：从 playwm 地址里取 video_id
  const first = firstImageUrl(playAddr);
  const match = /[?&]video_id=([^&]+)/.exec(first);
  return match ? match[1] : "";
}

function buildPlayUrl(uri: string, ratio: string): string {
  const params = new URLSearchParams({ video_id: uri, ratio, line: "0" });
  return PLAY_URL + "?" + params.toString();
}

/** 以短边像素推断清晰度标签（竖屏视频短边即宽度）。 */
function qualityLabelOf(item: DouyinItem): string {
  const width = numOr(item.video?.width, 0);
  const height = numOr(item.video?.height, 0);
  const shortSide = Math.min(width || Number.MAX_SAFE_INTEGER, height || Number.MAX_SAFE_INTEGER);
  if (!Number.isFinite(shortSide) || shortSide <= 0) return "高清";
  if (shortSide >= 2160) return "4K 超清";
  if (shortSide >= 1080) return "1080P 高清";
  if (shortSide >= 720) return "720P 高清";
  if (shortSide >= 540) return "540P 清晰";
  return "标清";
}

function bestRatio(item: DouyinItem): string {
  const width = numOr(item.video?.width, 0);
  const height = numOr(item.video?.height, 0);
  const shortSide = Math.min(width || 0, height || 0);
  if (shortSide >= 2160) return "2160p";
  if (shortSide >= 1080) return "1080p";
  if (shortSide >= 720) return "720p";
  return "540p";
}

function mapImages(item: DouyinItem): string[] {
  if (!Array.isArray(item.images)) return [];
  return item.images.map((image) => firstImageUrl(image)).filter(Boolean);
}

function mapTags(item: DouyinItem): string[] {
  if (!Array.isArray(item.text_extra)) return [];
  const tags: string[] = [];
  for (const extra of item.text_extra) {
    const name = strOr(extra?.hashtag_name, "").trim();
    if (name && !tags.includes(name)) tags.push(name);
  }
  return tags.slice(0, 20);
}

/** 把抖音作品映射成与 B 站一致的 VideoInfo，前端无需区分来源。 */
export function mapDouyinItem(item: DouyinItem, awemeId: string): VideoInfo {
  const playUri = playUriOf(item);
  const title = strOr(item.desc, "抖音作品 " + awemeId)
    .replace(/\s+/g, " ")
    .trim();
  const durationSeconds = Math.max(0, Math.round(numOr(item.video?.duration, 0) / 1000));
  const cover = firstImageUrl(item.video?.origin_cover) || firstImageUrl(item.video?.cover);
  const page: VideoPage = { cid: 0, page: 1, title, duration: durationSeconds };
  const statistics = item.statistics ?? {};
  const author = item.author ?? {};

  return {
    source: "douyin",
    siteName: "抖音",
    idLabel: "作品 ID",
    bvid: awemeId,
    aid: 0,
    title,
    cover,
    desc: strOr(item.desc, ""),
    duration: durationSeconds,
    pubdate: numOr(item.create_time, 0),
    owner: {
      mid: 0,
      name: strOr(author.nickname, strOr(author.unique_id, "抖音作者")),
      face: firstImageUrl(author.avatar_thumb) || firstImageUrl(author.avatar_medium),
      url: author.sec_uid ? "https://www.douyin.com/user/" + author.sec_uid : undefined,
    },
    stat: {
      view: numOr(statistics.play_count, 0),
      danmaku: 0,
      reply: numOr(statistics.comment_count, 0),
      favorite: numOr(statistics.collect_count, 0),
      coin: 0,
      share: numOr(statistics.share_count, 0),
      like: numOr(statistics.digg_count, 0),
    },
    pages: playUri ? [page] : [],
    videos: 1,
    redirectUrl: "https://www.douyin.com/video/" + awemeId,
    collection: null,
    tags: mapTags(item),
    images: mapImages(item),
    features: { video: Boolean(playUri), audio: false, subtitles: false, danmaku: false },
    preview: playUri ? { kind: "video", url: buildPlayUrl(playUri, bestRatio(item)) } : undefined,
  };
}

export async function getDouyinVideo(input: string): Promise<{ input: ParsedInput; video: VideoInfo }> {
  const awemeId = await resolveAwemeId(input);
  const item = await getDouyinItem(awemeId);
  return {
    input: { type: "douyin", awemeId, url: "https://www.douyin.com/video/" + awemeId },
    video: mapDouyinItem(item, awemeId),
  };
}

/* ------------------------------------------------------------------ 取流 */

/** HEAD 探测文件大小；失败不影响下载（仅用于预估体积）。 */
async function probeSize(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      headers: { "User-Agent": MOBILE_USER_AGENT, Referer: REFERER },
      cache: "no-store",
      signal: AbortSignal.timeout(SIZE_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const length = Number.parseInt(response.headers.get("content-length") ?? "", 10);
    return Number.isFinite(length) && length > 0 ? length : undefined;
  } catch {
    return undefined;
  }
}

/** 下载 CDN 资源所需的请求头（抖音不校验 Referer，但保留浏览器 UA 更稳）。 */
export function buildDouyinMediaHeaders(): Record<string, string> {
  return { "User-Agent": MOBILE_USER_AGENT, Referer: REFERER };
}

/** 抖音每个作品只有一个单文件 MP4（画面+音轨），清晰度由 ratio 决定。 */
export async function getDouyinStreams(awemeId: string): Promise<StreamsResponse> {
  const item = await getDouyinItem(awemeId);
  const playUri = playUriOf(item);
  if (!playUri) {
    throw new HttpError("该抖音作品没有视频流（可能是图集作品）", 422, "DOUYIN_NO_VIDEO");
  }
  const url = buildPlayUrl(playUri, bestRatio(item));
  const size = await probeSize(url);
  const label = qualityLabelOf(item);
  return {
    qualities: [{ qn: 0, label, codec: "avc", needsLogin: false }],
    audioQualities: [],
    selected: {
      qn: 0,
      label,
      codec: "avc",
      video: { url, backupUrls: [], size },
      audioOnly: false,
      audioEmbedded: true,
    },
  };
}
