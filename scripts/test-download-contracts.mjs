import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Exercise the real TypeScript contracts/routes without disk persistence or downloads.
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const cache = new Map();
const mocks = new Map();
const sourcePath = (file) => path.resolve(root, "src", file);
function load(file) {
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

mocks.set(sourcePath("server/paths.ts"), {
  readJsonFile: async () => null,
  writeJsonAtomic: async () => {},
  TASKS_FILE: "unused.json",
  resolveDownloadDir: () => "unused-downloads",
});
const { normalizeTask } = load(sourcePath("server/store.ts"));
const { buildYoutubeAudioOption, buildYoutubeQualityOptions } = load(sourcePath("server/youtube/yt-dlp.ts"));
const { getDownloadSelection, hasDownloadSelection } = load(sourcePath("lib/download-selection.ts"));
const { DEFAULT_SETTINGS } = load(sourcePath("lib/constants.ts"));
const settings = { ...DEFAULT_SETTINGS };
mocks.set(sourcePath("server/settings.ts"), { getSettings: async () => settings });
mocks.set(sourcePath("server/store.ts"), {
  loadTasksFromDisk: async () => [], saveTasksDebounced: () => {}, flushTasks: async () => {},
});
mocks.set(sourcePath("server/events.ts"), { publishTaskEvent: () => {} });
mocks.set(sourcePath("server/download/worker.ts"), {
  cleanupTaskTemp: async () => {},
  executeTask: async () => { throw new Error("Contract tests must not download media"); },
});
const { TaskManager } = load(sourcePath("server/download/manager.ts"));
const manager = new TaskManager();
manager.kickPump = () => {};
mocks.set(sourcePath("server/download/manager.ts"), { getTaskManager: () => manager });
const { POST } = load(sourcePath("app/api/tasks/route.ts"));

const identity = { id: "legacy", bvid: "BV1234567890", cid: 42, title: "测试资源", aid: 1 };
const selectionKeys = ["downloadVideo", "saveAudio", "saveSubtitles", "saveDanmaku"];
const none = Object.fromEntries(selectionKeys.map((key) => [key, false]));
async function post(body) {
  const response = await POST(new Request("http://localhost/api/tasks", {
    method: "POST", body: JSON.stringify({ ...identity, ...body }),
  }));
  return { status: response.status, data: await response.json() };
}

assert.deepEqual(getDownloadSelection({}), { ...none, downloadVideo: true });
assert.deepEqual(getDownloadSelection({ audioOnly: true }), { ...none, saveAudio: true });
assert.deepEqual(getDownloadSelection({ ...none, audioOnly: true, saveSubtitles: true }), { ...none, saveSubtitles: true });
assert.equal(normalizeTask({ ...identity, audioOnly: true }).saveAudio, true);
assert.equal(normalizeTask({ ...identity, audioOnly: true }).downloadVideo, false);
assert.deepEqual(normalizeTask(identity).savedFiles, []);
assert.equal(normalizeTask({ ...identity, ...none }), null);

for (let mask = 0; mask < 16; mask += 1) {
  const selection = Object.fromEntries(selectionKeys.map((key, bit) => [key, Boolean(mask & (1 << bit))]));
  assert.equal(hasDownloadSelection(selection), mask !== 0);
  const { status, data } = await post({ ...selection, embedSubtitles: true, embedDanmaku: true });
  assert.equal(status, mask ? 201 : 400, `selection ${mask}`);
  if (!mask) {
    assert.equal(data.code, "EMPTY_DOWNLOAD_SELECTION");
    continue;
  }
  for (const key of selectionKeys) assert.equal(data.task[key], selection[key]);
  assert.equal(data.task.audioOnly, !selection.downloadVideo && selection.saveAudio);
  assert.equal(data.task.embedSubtitles, selection.downloadVideo);
  assert.equal(data.task.embedDanmaku, selection.downloadVideo);
  assert.deepEqual(data.task.savedFiles, []);
  const restored = normalizeTask(JSON.parse(JSON.stringify(data.task)));
  assert.deepEqual(getDownloadSelection(restored), selection);
}

for (const key of selectionKeys) {
  assert.equal((await post({ [key]: "false" })).status, 400, `${key} must reject non-booleans`);
}
assert.equal((await post({ audioOnly: true })).data.task.saveAudio, true);
assert.equal((await post({ audioOnly: true })).data.task.downloadVideo, false);
const youtube = await post({
  source: "youtube",
  bvid: "AqI97zHMoQw",
  aid: 0,
  cid: 0,
  page: 1,
  qn: 720,
  qualityName: "720p（H.264 + AAC）",
  ytDlpFormatId: "232+140",
  youtubeContainer: "mkv",
  codec: "avc",
  downloadVideo: true,
  saveAudio: false,
  sourceUrl: "https://www.youtube.com/watch?v=AqI97zHMoQw",
});
assert.equal(youtube.status, 201);
assert.equal(youtube.data.task.source, "youtube");
assert.equal(youtube.data.task.qn, 720);
assert.equal(youtube.data.task.ytDlpFormatId, "232+140");
assert.equal(youtube.data.task.youtubeContainer, "mkv");
assert.equal(normalizeTask(JSON.parse(JSON.stringify(youtube.data.task))).ytDlpFormatId, "232+140");
assert.equal(normalizeTask(JSON.parse(JSON.stringify(youtube.data.task))).youtubeContainer, "mkv");
const youtubeWithoutTitle = await post({
  source: "youtube",
  bvid: "AqI97zHMoQw",
  title: undefined,
  partTitle: undefined,
  cid: 0,
  qn: 720,
  ytDlpFormatId: "232+140",
});
assert.equal(youtubeWithoutTitle.status, 201);
assert.equal(youtubeWithoutTitle.data.task.title, "YouTube 视频 AqI97zHMoQw");
assert.equal(youtubeWithoutTitle.data.task.partTitle, "YouTube 视频 AqI97zHMoQw");
assert.equal((await post({ source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, title: "YouTube", ytDlpFormatId: "bad id" })).status, 400);
assert.equal((await post({ source: "youtube", bvid: "bad-id", cid: 0, qn: 720, title: "YouTube", ytDlpFormatId: "232+140" })).status, 400);
assert.equal((await post({ source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 0, title: "YouTube", ytDlpFormatId: "140", downloadVideo: false, saveAudio: true, audioOnly: true, saveSubtitles: true })).status, 201);
assert.equal((await post({ source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, title: "YouTube", ytDlpFormatId: "232+140", downloadVideo: true, saveAudio: true })).data.code, "INVALID_YOUTUBE_SELECTION");
assert.equal((await post({ source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, title: "YouTube", ytDlpFormatId: "232+140", youtubeContainer: "avi" })).status, 400);

const twitter = await post({ source: "twitter", bvid: "1987654321098765432", cid: 0, title: "", partTitle: "" });
assert.equal(twitter.status, 201);
assert.equal(twitter.data.task.source, "twitter");
assert.equal(twitter.data.task.title, "X 视频 1987654321098765432");
assert.equal(twitter.data.task.qn, 0);
assert.equal(twitter.data.task.qualityName, "最佳画质");
assert.equal(twitter.data.task.sourceUrl, "https://x.com/i/status/1987654321098765432");
assert.equal(normalizeTask(JSON.parse(JSON.stringify(twitter.data.task))).source, "twitter");
assert.equal((await post({ source: "twitter", bvid: "not-a-status-id", cid: 0 })).status, 400);
assert.equal((await post({ source: "twitter", bvid: "1987654321098765432", cid: 0, audioOnly: true, downloadVideo: false, saveAudio: true })).data.code, "INVALID_TWITTER_SELECTION");

const youtubeQualities = buildYoutubeQualityOptions([
  { format_id: "136", ext: "mp4", height: 720, vcodec: "avc1.4D401F", acodec: "none", tbr: 70 },
  { format_id: "247", ext: "webm", height: 720, vcodec: "vp9", acodec: "none", tbr: 160 },
  { format_id: "135", ext: "mp4", height: 480, vcodec: "avc1.4D401F", acodec: "none", tbr: 34 },
  { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 129 },
]);
assert.deepEqual(youtubeQualities.map(({ height, formatId, requiresFfmpeg }) => ({ height, formatId, requiresFfmpeg })), [
  { height: 720, formatId: "136+140", requiresFfmpeg: true },
  { height: 480, formatId: "135+140", requiresFfmpeg: true },
]);
const youtubeAudio = buildYoutubeAudioOption([
  { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 128 },
  { format_id: "251", ext: "webm", vcodec: "none", acodec: "opus", abr: 160 },
]);
assert.equal(youtubeAudio.formatId, "140");
assert.equal(youtubeAudio.ext, "m4a");
assert.match(youtubeAudio.label, /M4A/);
assert.equal(buildYoutubeAudioOption([{ format_id: "251", ext: "webm", vcodec: "none", acodec: "opus", abr: 160 }]), null);

const douyin = await post({
  source: "douyin",
  bvid: "7587867698244144419",
  qn: 20,
  codec: "hevc",
  qualityName: "4K 超清 HEVC",
});
assert.equal(douyin.status, 201);
assert.equal(douyin.data.task.qn, 20);
assert.equal(douyin.data.task.codec, "hevc");
assert.equal(douyin.data.task.qualityName, "4K 超清 HEVC");
const douyinAudio = await post({
  source: "douyin",
  bvid: "7587867698244144419",
  downloadVideo: false,
  saveAudio: true,
  audioOnly: true,
});
assert.equal(douyinAudio.status, 201);
assert.equal(douyinAudio.data.task.downloadVideo, false);
assert.equal(douyinAudio.data.task.saveAudio, true);
assert.equal(douyinAudio.data.task.audioOnly, true);
settings.saveDanmaku = true;
assert.equal((await post({})).data.task.saveDanmaku, true);
assert.equal((await post({ saveDanmaku: false })).data.task.saveDanmaku, false);

const savedFile = { kind: "subtitle", filePath: "example.zh.srt", fileName: "example.zh.srt", fileSize: 20 };
const resource = normalizeTask({
  ...identity, ...none, saveSubtitles: true, format: "srt", status: "completed",
  embedSubtitles: true, savedFiles: [savedFile, null, { kind: "video" }],
});
assert.deepEqual(resource.savedFiles, [savedFile]);
assert.equal(resource.format, "srt");
assert.equal(resource.embedSubtitles, false);
assert.equal(resource.subtitleLangs, null);

// Selective subtitle contracts (POST /api/tasks, normalizeTask, TaskManager.importTasks).
const singleSubtitle = await post({ ...none, saveSubtitles: true, subtitleLangs: ["zh-CN"] });
assert.equal(singleSubtitle.status, 201);
assert.deepEqual(singleSubtitle.data.task.subtitleLangs, ["zh-CN"]);
assert.deepEqual(normalizeTask(JSON.parse(JSON.stringify(singleSubtitle.data.task))).subtitleLangs, ["zh-CN"]);

const dedupedSubtitles = await post({ ...none, saveSubtitles: true, subtitleLangs: [" zh-CN ", "en-US", "zh-CN"] });
assert.equal(dedupedSubtitles.status, 201);
assert.deepEqual(dedupedSubtitles.data.task.subtitleLangs, ["zh-CN", "en-US"]);

const omittedSubtitles = await post({ ...none, saveSubtitles: true });
assert.equal(omittedSubtitles.status, 201);
assert.equal(omittedSubtitles.data.task.subtitleLangs, null);

const disabledSubtitles = await post({ ...none, downloadVideo: true, saveSubtitles: false, subtitleLangs: ["zh-CN"] });
assert.equal(disabledSubtitles.status, 201);
assert.equal(disabledSubtitles.data.task.subtitleLangs, null);

const emptySubtitleSelection = await post({ ...none, saveSubtitles: true, subtitleLangs: [] });
assert.equal(emptySubtitleSelection.status, 400);
assert.equal(emptySubtitleSelection.data.code, "EMPTY_SUBTITLE_SELECTION");

for (const invalidSubtitleLangs of [
  "zh-CN",
  { lang: "zh-CN" },
  [""],
  ["   "],
  [123],
  ["zh\nCN"],
  ["zh\u0000CN"],
  ["a".repeat(65)],
]) {
  const invalid = await post({ ...none, saveSubtitles: true, subtitleLangs: invalidSubtitleLangs });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.code, "INVALID_BODY");
}

const malformedNormalized = normalizeTask({
  ...identity,
  ...none,
  saveSubtitles: true,
  subtitleLangs: [123, "", "   ", "zh\u0000CN", "a".repeat(65), " zh-CN ", "zh-CN", "en-US"],
});
assert.deepEqual(malformedNormalized.subtitleLangs, ["zh-CN", "en-US"]);
assert.equal(normalizeTask({ ...identity, ...none, saveSubtitles: true, subtitleLangs: "zh-CN" }).subtitleLangs, null);

const imports = new TaskManager();
imports.kickPump = () => {};
assert.equal(await imports.importTasks([resource, { ...resource }, { ...resource, saveSubtitles: false, saveDanmaku: true }]), 2);
assert.equal(
  await imports.importTasks([
    { ...resource, subtitleLangs: ["zh-CN"] },
    { ...resource, subtitleLangs: ["en-US"] },
    { ...resource, subtitleLangs: ["zh-CN"] },
  ]),
  2,
);
assert.equal(
  await imports.importTasks([
    { ...resource, subtitleLangs: ["zh-CN", "en-US"] },
    { ...resource, subtitleLangs: ["en-US", "zh-CN"] },
  ]),
  1,
);
for (const task of await imports.list()) {
  assert.equal(task.status, "paused");
  assert.deepEqual(task.savedFiles, []);
  assert.equal(task.filePath, null);
  assert.notEqual(task.id, identity.id);
}

console.log("Download contracts passed: YouTube and X queue contracts, download modes, validation, formats and import isolation.");
