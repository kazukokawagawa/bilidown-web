import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Run the actual file route and client file list against temporary local files.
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

let currentTask;
mocks.set(sourcePath("server/download/manager.ts"), {
  getTaskManager: () => ({ get: async (id) => id === "test" ? currentTask : null }),
});
const { GET } = load(sourcePath("app/api/tasks/[id]/file/route.ts"));
const { getTaskDownloadFiles, isSplitVideoTask, hasSplitAudioPart } = load(sourcePath("lib/download.ts"));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bilidown-files-test-"));
const createdPaths = [];
function fixture(fileName, content, kind) {
  const filePath = path.join(tempDir, fileName);
  fs.writeFileSync(filePath, content);
  createdPaths.push(filePath);
  return { filePath, fileName, fileSize: Buffer.byteLength(content), kind };
}
function get(query = "", headers = {}, id = "test") {
  return GET(new Request("http://localhost/api/tasks/" + id + "/file" + query, { headers }), {
    params: Promise.resolve({ id }),
  });
}
async function expectError(query, status, code, headers) {
  const response = await get(query, headers);
  assert.equal(response.status, status, query);
  assert.equal((await response.json()).code, code, query);
}

try {
  const subtitle = fixture("字幕.zh.srt", "1\n00:00:00,000 --> 00:00:01,000\n字幕\n", "subtitle");
  const xml = fixture("弹幕.xml", "<?xml version=\"1.0\"?><i></i>", "danmaku");
  const ass = fixture("弹幕.ass", "[Script Info]\nTitle: 弹幕\n", "danmaku");
  const audio = fixture("音频.m4a", "audio-file", "audio");
  currentTask = {
    id: "test", downloadVideo: false, saveAudio: true, saveSubtitles: true, saveDanmaku: true,
    audioOnly: true, format: "srt", status: "completed", ...subtitle,
    savedFiles: [subtitle, xml, ass, audio],
  };
  const entries = getTaskDownloadFiles(currentTask);
  assert.equal(entries.length, 4, "resource-only main file must not be duplicated");
  assert.equal(entries[0].label, "字幕 SRT");
  assert.equal(entries[1].label, "弹幕 XML");
  assert.equal(entries[2].label, "弹幕 ASS");
  assert.equal(entries[3].label, "独立音频");
  assert.equal(entries[3].url, "/api/tasks/test/file?file=3");
  assert.equal(isSplitVideoTask(currentTask), false);
  assert.equal(hasSplitAudioPart(currentTask), false);
  const main = await get();
  assert.equal(main.status, 200);
  assert.equal(await main.text(), fs.readFileSync(subtitle.filePath, "utf8"));

  const mimeTypes = ["application/x-subrip; charset=utf-8", "application/xml; charset=utf-8", "text/x-ssa; charset=utf-8", "audio/mp4"];
  for (let index = 0; index < mimeTypes.length; index += 1) {
    const response = await get("?file=" + index);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), mimeTypes[index]);
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.ok(response.headers.get("Content-Disposition").startsWith("attachment;"));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(currentTask.savedFiles[index].filePath));
  }
  const partial = await get("?file=3", { range: "bytes=2-5" });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("Content-Range"), "bytes 2-5/10");
  assert.equal(await partial.text(), "dio-");
  const suffix = await get("?file=3", { range: "bytes=-4" });
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), "file");
  const remainder = await get("?file=3", { range: "bytes=6-" });
  assert.equal(remainder.status, 206);
  assert.equal(await remainder.text(), "file");
  await expectError("?file=3", 416, "INVALID_RANGE", { range: "bytes=20-30" });
  for (const selector of ["", "-1", "1.5", "01", "1e0", "../../secret", "9007199254740992"]) {
    await expectError("?file=" + encodeURIComponent(selector), 400, "INVALID_FILE");
  }
  await expectError("?file=4", 404, "TASK_FILE_NOT_FOUND");
  await expectError("?file=0&part=audio", 400, "INVALID_FILE");
  await expectError("?part=subtitle", 400, "INVALID_PART");
  await expectError("?part=video", 404, "TASK_PART_NOT_AVAILABLE");
  await expectError("?part=audio", 404, "TASK_PART_NOT_AVAILABLE");
  assert.equal((await get("", {}, "missing")).status, 404);

  // Historical task records have no explicit selection or savedFiles fields.
  const video = fixture("旧任务.video.m4s", "video-part", "video");
  fixture("旧任务.audio.m4s", "audio-part", "audio");
  currentTask = { id: "test", format: "m4s", audioOnly: false, ...video };
  assert.equal(isSplitVideoTask(currentTask), true);
  assert.equal(hasSplitAudioPart(currentTask), true);
  assert.equal(getTaskDownloadFiles(currentTask).length, 2);
  assert.equal(await (await get("?part=video")).text(), "video-part");
  assert.equal(await (await get("?part=audio")).text(), "audio-part");
  currentTask = { ...currentTask, fileName: "无声-旧任务.video.m4s" };
  assert.equal(hasSplitAudioPart(currentTask), false);
  currentTask = { ...currentTask, downloadVideo: false, saveAudio: true };
  assert.equal(isSplitVideoTask(currentTask), false, "independent m4s audio cannot be browser merged");
  await expectError("?part=video", 404, "TASK_PART_NOT_AVAILABLE");
  currentTask = { ...currentTask, filePath: path.join(tempDir, "missing.m4s") };
  await expectError("", 404, "TASK_FILE_MISSING");
  console.log("Download file checks passed: resource entries, safe selectors, MIME, Range, legacy parts, merge eligibility.");
} finally {
  for (const filePath of createdPaths) fs.unlinkSync(filePath);
  fs.rmdirSync(tempDir);
}
