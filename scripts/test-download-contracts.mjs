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
const imports = new TaskManager();
imports.kickPump = () => {};
assert.equal(await imports.importTasks([resource, { ...resource }, { ...resource, saveSubtitles: false, saveDanmaku: true }]), 2);
for (const task of await imports.list()) {
  assert.equal(task.status, "paused");
  assert.deepEqual(task.savedFiles, []);
  assert.equal(task.filePath, null);
  assert.notEqual(task.id, identity.id);
}

console.log("Download contracts passed: 16 selections, Douyin quality persistence, request validation, legacy defaults and import isolation.");
