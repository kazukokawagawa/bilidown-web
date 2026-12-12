import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Exercise /api/bili/subtitles, subtitle selection helpers, and client file listing without network calls.
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const cache = new Map();
const mocks = new Map();
const sourcePath = (file) => path.resolve(root, "src", file);

function load(file) {
  file = path.resolve(file);
  if (mocks.has(file)) return mocks.get(file);
  if (cache.has(file)) return cache.get(file).exports;
  const loadedModule = { exports: {} };
  cache.set(file, loadedModule);
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const localRequire = (id) => {
    if (!id.startsWith(".") && !id.startsWith("@/")) return require(id);
    const resolved = id.startsWith("@/") ? sourcePath(id.slice(2)) : path.resolve(path.dirname(file), id);
    return load(resolved.endsWith(".ts") ? resolved : resolved + ".ts");
  };
  new Function("require", "module", "exports", compiled)(localRequire, loadedModule, loadedModule.exports);
  return loadedModule.exports;
}

const sampleTracks = [
  { lang: "zh-CN", label: "中文（中国）", url: "https://sub.fixture/zh-CN.json", ai: false },
  { lang: "en-US", label: "英语（美国）", url: "https://sub.fixture/en-US.json", ai: false },
  { lang: "ai-zh", label: "中文（自动翻译）", url: "https://sub.fixture/ai-zh.json", ai: true },
  { lang: "ai-ja", label: "日语（自动翻译）", url: "https://sub.fixture/ai-ja.json", ai: true },
];

let cookieImpl = async () => ({ SESSDATA: "cookie-value" });
let videoInfoImpl = async () => ({ aid: 999 });
let subtitlesImpl = async () => sampleTracks;

mocks.set(sourcePath("server/settings.ts"), {
  getCookie: (...args) => cookieImpl(...args),
});
mocks.set(sourcePath("server/bili/client.ts"), {
  getVideoInfo: (...args) => videoInfoImpl(...args),
});
mocks.set(sourcePath("server/bili/subtitles.ts"), {
  getVideoSubtitles: (...args) => subtitlesImpl(...args),
});

const { GET } = load(sourcePath("app/api/bili/subtitles/route.ts"));
const {
  defaultSubtitleSelection,
  formatSubtitleSelectionSummary,
  mergeSubtitleTracks,
  normalizeSubtitleLangs,
  reconcileSubtitleSelection,
  toggleAllSubtitleLangs,
  toggleSubtitleLang,
} = load(sourcePath("lib/subtitle-selection.ts"));
const { getTaskDownloadFiles } = load(sourcePath("lib/download.ts"));

async function getSubtitles(query = "") {
  const response = await GET(new Request("http://localhost/api/bili/subtitles" + query));
  return { status: response.status, data: await response.json() };
}

test("GET /api/bili/subtitles validates inputs, resolves aid, and wraps upstream errors", async (t) => {
  await t.test("rejects invalid cid, aid, bvid, and missing video identity", async () => {
    for (const query of ["", "?aid=1", "?cid=0", "?cid=-1&aid=1", "?cid=abc&aid=1"]) {
      const res = await getSubtitles(query);
      assert.equal(res.status, 400, query);
      assert.equal(res.data.code, "INVALID_CID", query);
    }
    for (const query of ["?cid=10&aid=0", "?cid=10&aid=-5", "?cid=10&aid=abc"]) {
      const res = await getSubtitles(query);
      assert.equal(res.status, 400, query);
      assert.equal(res.data.code, "INVALID_AID", query);
    }
    for (const query of ["?cid=10&bvid=bad", "?cid=10&bvid=av123456"]) {
      const res = await getSubtitles(query);
      assert.equal(res.status, 400, query);
      assert.equal(res.data.code, "INVALID_BVID", query);
    }
    const missingId = await getSubtitles("?cid=10");
    assert.equal(missingId.status, 400);
    assert.equal(missingId.data.code, "MISSING_VIDEO_ID");
  });

  await t.test("returns tracks directly when aid and cid are provided", async () => {
    let infoCalled = false;
    let receivedOptions = null;
    cookieImpl = async () => ({ SESSDATA: "sess" });
    videoInfoImpl = async () => {
      infoCalled = true;
      return { aid: 1 };
    };
    subtitlesImpl = async (options) => {
      receivedOptions = options;
      return sampleTracks;
    };

    const res = await getSubtitles("?aid=100&cid=200");
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { tracks: sampleTracks });
    assert.equal(infoCalled, false);
    assert.equal(receivedOptions.aid, 100);
    assert.equal(receivedOptions.cid, 200);
    assert.deepEqual(receivedOptions.cookie, { SESSDATA: "sess" });
    assert.equal(receivedOptions.throwOnError, true);
  });

  await t.test("resolves aid from bvid when aid is omitted", async () => {
    let infoArgs = null;
    let subtitleArgs = null;
    videoInfoImpl = async (id, cookie) => {
      infoArgs = { id, cookie };
      return { aid: 888 };
    };
    subtitlesImpl = async (options) => {
      subtitleArgs = options;
      return sampleTracks.slice(0, 2);
    };

    const res = await getSubtitles("?bvid=BV1234567890&cid=300");
    assert.equal(res.status, 200);
    assert.equal(res.data.tracks.length, 2);
    assert.deepEqual(infoArgs.id, { bvid: "BV1234567890" });
    assert.equal(subtitleArgs.aid, 888);
    assert.equal(subtitleArgs.cid, 300);

    videoInfoImpl = async () => ({ aid: 0 });
    const notFound = await getSubtitles("?bvid=BV1234567890&cid=300");
    assert.equal(notFound.status, 404);
    assert.equal(notFound.data.code, "VIDEO_NOT_FOUND");
  });

  await t.test("maps plain upstream Error to 502 BILI_SUBTITLE_ERROR instead of returning empty tracks", async () => {
    subtitlesImpl = async () => {
      throw new Error("WBI request failed: HTTP 503");
    };
    const res = await getSubtitles("?aid=100&cid=200");
    assert.equal(res.status, 502);
    assert.equal(res.data.code, "BILI_SUBTITLE_ERROR");
    assert.match(res.data.error, /HTTP 503/);

    subtitlesImpl = async () => {
      throw Object.assign(new Error("B站拒绝访问"), { status: 403, code: "BILI_FORBIDDEN" });
    };
    const passThrough = await getSubtitles("?aid=100&cid=200");
    assert.equal(passThrough.status, 403);
    assert.equal(passThrough.data.code, "BILI_FORBIDDEN");
  });
});

test("subtitle selection helpers support single, partial, all, merge, and reconciliation modes", () => {
  assert.deepEqual(normalizeSubtitleLangs([" zh-CN ", "", "en-US", "zh-CN"]), ["zh-CN", "en-US"]);

  assert.deepEqual(defaultSubtitleSelection([]), []);
  assert.deepEqual(defaultSubtitleSelection([sampleTracks[1]]), ["en-US"]);
  assert.deepEqual(defaultSubtitleSelection(sampleTracks), ["zh-CN"]);

  const merged = mergeSubtitleTracks([
    [
      { lang: "ai-ja", label: "日语（AI）", url: "https://a/ai-ja", ai: true },
      { lang: "en-US", label: "英语（AI）", url: "https://a/ai-en", ai: true },
    ],
    [
      { lang: "en-US", label: "英语（美国）", url: "https://b/en", ai: false },
      { lang: "zh-CN", label: "中文（中国）", url: "https://b/zh", ai: false },
      { lang: "ai-zh", label: "中文（AI）", url: "https://b/ai-zh", ai: true },
    ],
  ]);
  assert.deepEqual(merged.map((track) => track.lang), ["zh-CN", "en-US", "ai-zh", "ai-ja"]);
  assert.equal(merged[1].ai, false, "manual track must take precedence over AI track for the same lang");

  // Single-track toggle, partial multi-track toggle, and select-all / clear-all.
  let selected = defaultSubtitleSelection(merged);
  selected = toggleSubtitleLang(selected, "ai-ja", merged);
  assert.deepEqual(selected, ["zh-CN", "ai-ja"], "keeps display order regardless of toggle order");
  selected = toggleSubtitleLang(selected, "zh-CN", merged);
  assert.deepEqual(selected, ["ai-ja"]);
  selected = toggleAllSubtitleLangs(true, merged);
  assert.deepEqual(selected, ["zh-CN", "en-US", "ai-zh", "ai-ja"]);
  selected = toggleAllSubtitleLangs(false, merged);
  assert.deepEqual(selected, []);

  // Reconciliation invariants across initial, preserve, and target-change.
  assert.deepEqual(reconcileSubtitleSelection(merged, ["en-US"], "initial"), ["zh-CN"]);
  assert.deepEqual(reconcileSubtitleSelection(merged, [], "preserve"), []);
  assert.deepEqual(reconcileSubtitleSelection(merged, ["en-US", "missing"], "preserve"), ["en-US"]);
  assert.deepEqual(reconcileSubtitleSelection(merged, [], "target-change"), [], "explicit empty selection stays empty on target change");
  assert.deepEqual(reconcileSubtitleSelection(merged, ["ai-ja", "missing"], "target-change"), ["ai-ja"]);
  assert.deepEqual(reconcileSubtitleSelection(merged, ["missing-only"], "target-change"), ["zh-CN"]);

  // Summary formatting for DownloadPanel.
  assert.equal(formatSubtitleSelectionSummary(merged, []), "");
  assert.equal(formatSubtitleSelectionSummary(merged, ["zh-CN"]), "中文（中国）");
  assert.equal(formatSubtitleSelectionSummary(merged, ["zh-CN", "ai-ja"]), "中文（中国）、日语（AI）");
  assert.equal(formatSubtitleSelectionSummary(merged, ["zh-CN", "en-US", "ai-zh"]), "中文（中国）等 3 条（共 4 条）");
  assert.equal(formatSubtitleSelectionSummary(merged, ["zh-CN", "en-US", "ai-zh", "ai-ja"]), "全部 4 条语言");
});

test("getTaskDownloadFiles exposes only selected subtitle files on standalone tasks", () => {
  const singleSubtitleTask = {
    id: "sub-single",
    downloadVideo: false,
    saveAudio: false,
    saveSubtitles: true,
    saveDanmaku: false,
    audioOnly: false,
    format: "srt",
    status: "completed",
    subtitleLangs: ["en-US"],
    filePath: "D:/downloads/字幕/Example.en-US.srt",
    fileName: "Example.en-US.srt",
    fileSize: 128,
    savedFiles: [
      {
        kind: "subtitle",
        filePath: "D:/downloads/字幕/Example.en-US.srt",
        fileName: "Example.en-US.srt",
        fileSize: 128,
      },
    ],
  };
  const singleEntries = getTaskDownloadFiles(singleSubtitleTask);
  assert.equal(singleEntries.length, 1);
  assert.equal(singleEntries[0].kind, "subtitle");
  assert.equal(singleEntries[0].fileName, "Example.en-US.srt");
  assert.equal(singleEntries[0].url, "/api/tasks/sub-single/file");

  const partialSubtitleTask = {
    ...singleSubtitleTask,
    id: "sub-partial",
    subtitleLangs: ["zh-CN", "ai-ja"],
    filePath: "D:/downloads/字幕/Example.zh-CN.srt",
    fileName: "Example.zh-CN.srt",
    savedFiles: [
      {
        kind: "subtitle",
        filePath: "D:/downloads/字幕/Example.zh-CN.srt",
        fileName: "Example.zh-CN.srt",
        fileSize: 100,
      },
      {
        kind: "subtitle",
        filePath: "D:/downloads/字幕/Example.ai-ja.srt",
        fileName: "Example.ai-ja.srt",
        fileSize: 120,
      },
    ],
  };
  const partialEntries = getTaskDownloadFiles(partialSubtitleTask);
  assert.equal(partialEntries.length, 2);
  assert.deepEqual(partialEntries.map((entry) => entry.fileName), ["Example.zh-CN.srt", "Example.ai-ja.srt"]);
  assert.deepEqual(partialEntries.map((entry) => entry.url), [
    "/api/tasks/sub-partial/file",
    "/api/tasks/sub-partial/file?file=1",
  ]);
});
