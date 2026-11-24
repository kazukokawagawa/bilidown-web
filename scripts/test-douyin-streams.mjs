import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const clientFile = path.join(root, "src/server/douyin/client.ts");
const moduleCache = new Map();
const mocks = new Map([
  ["@/lib/link-input", { extractDouyinUrl: (input) => /^https?:\/\/(?:www\.)?(?:douyin\.com|iesdouyin\.com)(?:[/:?#]|$)/i.test(input) ? input : null }],
  ["../http", { HttpError: class HttpError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } } }],
]);

function load(file) {
  file = path.resolve(file);
  if (moduleCache.has(file)) return moduleCache.get(file).exports;
  const loaded = { exports: {} };
  moduleCache.set(file, loaded);
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const localRequire = (specifier) => {
    if (mocks.has(specifier)) return mocks.get(specifier);
    if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return require(specifier);
    const target = specifier.startsWith("@/")
      ? path.join(root, "src", specifier.slice(2))
      : path.resolve(path.dirname(file), specifier);
    return load(target.endsWith(".ts") ? target : target + ".ts");
  };
  new Function("require", "module", "exports", code)(localRequire, loaded, loaded.exports);
  return loaded.exports;
}

const item = {
  aweme_id: "7587867698244144419",
  desc: "恋雪季",
  statistics: { play_count: "12.3万", danmaku_count: "456", digg_count: "789", comment_count: "123", collect_count: "45", share_count: "67" },
  video: {
    width: 2160,
    height: 3840,
    play_addr: { uri: "fallback" },
    bit_rate: [
      {
        gear_name: "adapt_2160p_1",
        quality_type: 20,
        bit_rate: 28000000,
        data_size: 29900000000,
        play_addr: { uri: "ultra" },
      },
      {
        gear_name: "adapt_1080p_1",
        quality_type: 16,
        bit_rate: 9000000,
        data_size: 900000000,
        play_addr: { uri: "full-hd-avc" },
      },
      {
        gear_name: "adapt_1080p_1",
        quality_type: 16,
        bit_rate: 12000000,
        is_h265: true,
        play_addr: { uri: "full-hd-hevc" },
      },
      {
        gear_name: "adapt_720p_1",
        quality_type: 8,
        bit_rate: 3000000,
        play_addr: { uri: "hd" },
      },
    ],
  },
};

function htmlForVideo(video, leadingItems = []) {
  return "<script>window._ROUTER_DATA = " + JSON.stringify({
    loaderData: { video: { videoInfoRes: { item_list: [...leadingItems, video] } } },
  }) + ";</script>";
}
let html = htmlForVideo(item, [{ aweme_id: "7587867698244144420", statistics: { play_count: 999999 } }]);
const originalFetch = globalThis.fetch;
const requests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  requests.push({ url, method: init.method ?? "GET" });
  if (url.includes("ttwid/union/register")) {
    return new Response("", { status: 200, headers: { "set-cookie": "ttwid=fixture-token; Path=/" } });
  }
  if (url.includes("iesdouyin.com/share/video/")) return new Response(html, { status: 200 });
  if (init.method === "HEAD") {
    const probeUrl = new URL(url);
    const id = probeUrl.searchParams.get("video_id");
    const ratio = probeUrl.searchParams.get("ratio");
    if (id === "fallback") {
      const streams = {
        default: ["29902231796", '"etag-4k"'],
        "1440p": ["1910499846", '"etag-1080"'],
        "1080p": ["1910499846", '"etag-1080"'],
        "720p": ["1446320247", '"etag-720"'],
        "540p": ["1525737465", '"etag-540"'],
        "480p": ["1910499846", '"etag-1080"'],
        "360p": ["1910499846", '"etag-1080"'],
      };
      const [size, etag] = streams[ratio];
      return new Response(null, { status: 200, headers: { "content-length": size, etag } });
    }
    return new Response(null, { status: 200, headers: { "content-length": "120000000" } });
  }
  throw new Error("Unexpected request: " + url);
};

try {
  const { getDouyinStreams, getDouyinVideo } = load(clientFile);
  const result = await getDouyinStreams("7587867698244144419", 16, "hevc");
  assert.deepEqual(result.qualities.map(({ qn, codec, label }) => ({ qn, codec, label })), [
    { qn: 20, codec: "avc", label: "4K 超清" },
    { qn: 16, codec: "avc", label: "1080P 高清" },
    { qn: 16, codec: "hevc", label: "1080P 高清 HEVC" },
    { qn: 8, codec: "avc", label: "720P 高清" },
  ]);
  assert.equal(result.selected.qn, 16);
  assert.equal(result.selected.codec, "hevc");
  assert.equal(result.selected.video.size, 120000000);
  assert.equal(new URL(result.selected.video.url).searchParams.get("video_id"), "full-hd-hevc");
  assert.equal(new URL(result.selected.video.url).searchParams.get("ratio"), "1080p");
  assert.equal(requests.filter(({ method }) => method === "HEAD").length, 4);

  const fourK = await getDouyinStreams("7587867698244144419", 20);
  assert.equal(fourK.selected.label, "4K 超清");
  assert.equal(fourK.selected.video.size, 29900000000);
  assert.equal(new URL(fourK.selected.video.url).searchParams.get("video_id"), "ultra");
  assert.equal(new URL(fourK.selected.video.url).searchParams.get("ratio"), "default");

  const parsed = await getDouyinVideo("7587867698244144419");
  assert.equal(parsed.video.stat.view, 0);
  assert.equal(parsed.video.stat.danmaku, 0);
  assert.equal(parsed.video.stat.like, 789);
  assert.equal(parsed.video.stat.reply, 123);
  assert.equal(parsed.video.stat.favorite, 45);
  assert.equal(parsed.video.stat.share, 67);

  html = htmlForVideo({
    aweme_id: "7587867698244144419",
    video: { width: 3840, height: 2160, play_addr: { uri: "fallback" }, bit_rate: null },
  });
  const audioOnly = await getDouyinStreams("7587867698244144419", 2160, "avc", true);
  assert.equal(audioOnly.selected.qn, 720);
  assert.equal(audioOnly.selected.video.size, 1446320247);
  assert.equal(new URL(audioOnly.selected.video.url).searchParams.get("ratio"), "720p");

  html = htmlForVideo({
    aweme_id: "7587867698244144419",
    video: { width: 3840, height: 2160, play_addr: { uri: "fallback" }, bit_rate: null },
  });
  const fallback = await getDouyinStreams("7587867698244144419", 2160);
  assert.deepEqual(fallback.qualities.map(({ qn, label }) => ({ qn, label })), [
    { qn: 2160, label: "4K 超清" },
    { qn: 1080, label: "1080P 高清" },
    { qn: 720, label: "720P 高清" },
    { qn: 540, label: "540P 清晰" },
  ]);
  assert.equal(fallback.selected.qn, 2160);
  assert.equal(fallback.selected.video.size, 29902231796);
  assert.equal(new URL(fallback.selected.video.url).searchParams.get("ratio"), "default");

  const sevenResolutions = [2160, 1440, 1080, 720, 540, 480, 360];
  html = htmlForVideo({
    aweme_id: "7587867698244144419",
    video: {
      width: 3840,
      height: 2160,
      play_addr: { uri: "fallback" },
      bit_rate: sevenResolutions.map((height) => ({
        gear_name: "adapt_" + String(height) + "p_1",
        quality_type: height,
        data_size: 1000000000 + height,
        play_addr: { uri: "tier-" + String(height) },
      })),
    },
  });
  const allSeven = await getDouyinStreams("7587867698244144419", 1440);
  assert.deepEqual(allSeven.qualities.map(({ qn }) => qn), sevenResolutions);
  assert.equal(allSeven.selected.qn, 1440);
  assert.equal(new URL(allSeven.selected.video.url).searchParams.get("video_id"), "tier-1440");
  assert.equal(new URL(allSeven.selected.video.url).searchParams.get("ratio"), "1440p");

  const resolutions = [2160, 1440, 1080, 720, 540, 480, 360];
  html = htmlForVideo({
    aweme_id: "7587867698244144419",
    video: {
      width: 3840,
      height: 2160,
      play_addr: { uri: "fallback" },
      bit_rate: resolutions.map((height) => ({
        gear_name: "adapt_" + String(height) + "p_1",
        quality_type: height,
        data_size: 1000000000 + height,
        play_addr: { uri: "tier-" + String(height) },
      })),
    },
  });
  const sevenTiers = await getDouyinStreams("7587867698244144419", 1440);
  assert.deepEqual(sevenTiers.qualities.map(({ qn }) => qn), resolutions);
  assert.equal(sevenTiers.selected.qn, 1440);
  assert.equal(new URL(sevenTiers.selected.video.url).searchParams.get("video_id"), "tier-1440");
  assert.equal(new URL(sevenTiers.selected.video.url).searchParams.get("ratio"), "1440p");
  assert.equal(requests.filter(({ method }) => method === "HEAD").length, 36);

  html = htmlForVideo({
    aweme_id: "7700628770583248497",
    aweme_type: 2,
    desc: "图文简介\n#旅行",
    // 真实图文数据也会带占位 play_addr；aweme_type 才是图文判断的关键。
    video: { duration: 0, play_addr: { uri: "image-note-placeholder" }, bit_rate: null },
    images: [
      {
        url_list: ["https://p3.douyinpic.com/preview.jpeg"],
        download_url_list: ["https://p3.douyinpic.com/original.jpeg"],
        live_photo_video: { play_addr: { url_list: ["https://v3.douyinvod.com/live.mp4"] } },
      },
      { url_list: ["https://p3.douyinpic.com/second.webp"] },
    ],
  });
  const imagePost = await getDouyinVideo("7700628770583248497");
  assert.equal(imagePost.video.features.video, false);
  assert.equal(imagePost.video.pages.length, 0);
  assert.equal(imagePost.video.preview, undefined);
  assert.equal(imagePost.video.desc, "图文简介\n#旅行");
  assert.deepEqual(imagePost.video.images, [
    {
      url: "https://p3.douyinpic.com/preview.jpeg",
      downloadUrl: "https://p3.douyinpic.com/original.jpeg",
      liveVideoUrl: "https://v3.douyinvod.com/live.mp4",
    },
    { url: "https://p3.douyinpic.com/second.webp" },
  ]);

  console.log("Douyin seven bitrates, true 4K default ratio, alias filtering and sizes passed.");
} finally {
  globalThis.fetch = originalFetch;
}
