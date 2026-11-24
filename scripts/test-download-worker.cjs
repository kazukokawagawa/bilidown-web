/* Run with: node --test scripts/test-download-worker.cjs */
/* eslint-disable @typescript-eslint/no-require-imports -- This CommonJS harness compiles TypeScript with an isolated require function. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");

// Compile the real worker/helpers in memory; only external services and ffmpeg are replaced.
function loadWorker(mocks, fetch) {
  const cache = new Map();
  function load(file) {
    file = path.resolve(file);
    if (mocks.has(file)) return mocks.get(file);
    if (cache.has(file)) return cache.get(file).exports;
    const loadedModule = { exports: {} };
    cache.set(file, loadedModule);
    const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const localRequire = (specifier) => {
      if (mocks.has(specifier)) return mocks.get(specifier);
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return require(specifier);
      const target = specifier.startsWith("@/")
        ? path.join(root, "src", specifier.slice(2)) : path.resolve(path.dirname(file), specifier);
      return load(target.endsWith(".ts") ? target : target + ".ts");
    };
    new Function("require", "module", "exports", "fetch", code)(localRequire, loadedModule, loadedModule.exports, fetch);
    return loadedModule.exports;
  }
  return load(path.join(root, "src/server/download/worker.ts"));
}

async function fixture(options = {}) {
  const downloadDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bilidown-worker-test-"));
  const controller = new AbortController();
  const calls = { streams: 0, ffmpeg: 0, media: [], mkv: [], remux: [], audioExtracts: [], copies: 0 };
  const tracks = options.tracks ?? ["zh-CN", "en-US"];
  const settings = {
    downloadDir, namingTemplate: "{title}", listFolder: true, downloadThreads: 1,
    mergeWithFfmpeg: options.mergeWithFfmpeg ?? true, ffmpegPath: "ffmpeg", cookie: {},
    danmakuFontSize: 25, danmakuOpacity: 1,
  };
  const task = {
    id: "test-task", bvid: "BV-test", aid: 1, cid: 2, page: 1,
    title: "Example", partTitle: "Part", upName: "Author", qn: 80, qualityName: "1080P", codec: "avc",
    audioQualityId: 0, audioQualityName: "自动", format: "mp4", audioOnly: false,
    downloadVideo: false, saveAudio: false, saveSubtitles: false, saveDanmaku: false,
    embedSubtitles: false, embedDanmaku: false, savedFiles: [], ...options.task,
  };
  const mocks = new Map();
  const mock = (file, value) => mocks.set(path.join(root, "src/server", file + ".ts"), value);
  mock("settings", { getSettings: async () => settings });
  mock("bili/client", {
    buildBiliHeaders: () => ({}),
    getVideoInfo: async () => ({
      aid: 1, title: "Example", duration: 10, owner: { name: "Author" },
      pages: [{ cid: 2, title: "Part", duration: 10 }],
    }),
    getPlayStreams: async (request) => {
      calls.streams += 1;
      calls.streamRequest = request;
      return { selected: {
        qn: 80, label: "1080P", codec: "avc", audioOnly: request.audioOnly,
        video: { url: "https://fixture/video", backupUrls: [], size: 5 },
        ...(!options.noAudio ? {
          audio: { url: "https://fixture/audio", backupUrls: [], size: 3 },
          audioQuality: { id: 30280, label: "192K", kind: options.audioKind ?? "aac" },
        } : {}),
      } };
    },
  });
  mock("douyin/client", {
    buildDouyinMediaHeaders: () => ({}),
    getDouyinStreams: async (awemeId, qn, codec, audioOnly = false) => {
      calls.douyinStreamRequest = { awemeId, qn, codec, audioOnly };
      return { selected: {
        qn, label: qn === 2160 ? "4K 超清" : "1080P 高清", codec, audioOnly: false,
        video: { url: "https://fixture/douyin-" + String(qn), backupUrls: [], size: 5 },
        audioEmbedded: true,
      } };
    },
  });
  mock("bili/subtitles", {
    getVideoSubtitles: async () => {
      if (options.subtitleListError) throw new Error("subtitle list unavailable");
      return tracks.map((lang) => ({ lang, label: lang, url: lang }));
    },
    downloadSubtitleCues: async (track) => {
      if (options.subtitleTrackError) throw new Error("HTTP 503");
      return [{ content: track.lang }];
    },
    cuesToSrt: (cues) => "1\n00:00:00,000 --> 00:00:01,000\n" + cues[0].content + "\n",
    subtitleLanguageCode: (lang) => lang,
  });
  mock("bili/danmaku", {
    fetchVideoDanmaku: async () => ({ entries: options.emptyDanmaku ? [] : [{ text: "弹幕" }], xml: "<i>弹幕</i>" }),
    buildDanmakuAss: () => "[Script Info]\n[Events]\n弹幕",
  });
  mock("ffmpeg", {
    detectFfmpeg: async () => { calls.ffmpeg += 1; return { available: options.ffmpegAvailable ?? true }; },
    mergeDashToMkv: async (input) => {
      calls.mkv.push(input);
      await fsp.writeFile(input.outputPath, options.mergeError ? "partial" : "merged-mkv");
      if (options.mergeError) throw new Error("mkv merge failed");
    },
    mergeDashToMp4: async (input) => {
      if (options.mergeError) throw new Error("mp4 merge failed");
      await fsp.writeFile(input.outputPath, "merged-mp4");
    },
    extractAudioToM4a: async (input) => {
      calls.audioExtracts.push(input);
      await fsp.writeFile(input.outputPath, "extracted-audio");
    },
    remuxToContainer: async (input) => {
      calls.remux.push(input);
      if (options.remuxError) throw new Error("remux failed");
      await fsp.copyFile(input.inputPath, input.outputPath);
    },
  });
  if (options.abortOnCopy) {
    mocks.set("node:fs/promises", {
      ...fsp,
      copyFile: async (...args) => {
        await fsp.copyFile(...args);
        calls.copies += 1;
        if (calls.copies === options.abortOnCopy) controller.abort();
      },
    });
  }
  const worker = loadWorker(mocks, async (url) => {
    calls.media.push(url);
    const data = url.endsWith("video") ? "video" : "aud";
    return new Response(data, { headers: { "Content-Length": String(data.length) } });
  });
  const patches = [];
  return {
    calls, downloadDir, task,
    execute: (overrides = {}) => worker.executeTask({ task: { ...task, ...overrides }, signal: controller.signal, patch: (value) => patches.push(value) }),
    cleanup: () => fsp.rm(downloadDir, { recursive: true, force: true }),
  };
}

async function withFixture(options, action) {
  const fixtureValue = await fixture(options);
  try { await action(fixtureValue); } finally { await fixtureValue.cleanup(); }
}

test("composable download worker", async (t) => {
  await t.test("Douyin worker refetches and downloads the task's selected quality", () => withFixture({
    task: {
      source: "douyin", bvid: "7587867698244144419", cid: 0, qn: 2160,
      codec: "hevc", qualityName: "4K 超清", downloadVideo: true,
    },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.format, "mp4");
    assert.equal(result.fileName, "7587867698244144419.mp4");
    assert.deepEqual(calls.douyinStreamRequest, {
      awemeId: "7587867698244144419", qn: 2160, codec: "hevc", audioOnly: false,
    });
    assert.ok(calls.media.includes("https://fixture/douyin-2160"));
    assert.equal(calls.streams, 0);
  }));

  await t.test("Douyin pure-audio task extracts the embedded track as M4A", () => withFixture({
    task: {
      source: "douyin", bvid: "7587867698244144419", cid: 0, qn: 2160,
      codec: "hevc", qualityName: "4K 超清", downloadVideo: false, saveAudio: true, audioOnly: true,
    },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.format, "m4a");
    assert.equal(result.fileName, "7587867698244144419.m4a");
    assert.equal(await fsp.readFile(result.filePath, "utf8"), "extracted-audio");
    assert.equal(calls.audioExtracts.length, 1);
    assert.deepEqual(calls.douyinStreamRequest, {
      awemeId: "7587867698244144419", qn: 2160, codec: "hevc", audioOnly: true,
    });
    assert.equal(calls.streams, 0);
  }));

  await t.test("Douyin audio-only without ffmpeg stops before downloading the video", () => withFixture({
    ffmpegAvailable: false,
    task: {
      source: "douyin", bvid: "7587867698244144419", cid: 0, qn: 2160,
      codec: "hevc", downloadVideo: false, saveAudio: true, audioOnly: true,
    },
  }, async ({ execute, calls }) => {
    await assert.rejects(execute, /需要可用的服务端 FFmpeg/);
    assert.deepEqual(calls.media, []);
    assert.equal(calls.audioExtracts.length, 0);
  }));

  await t.test("subtitle-only downloads all languages without streams or ffmpeg", () => withFixture({
    task: { saveSubtitles: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.format, "srt");
    assert.equal(result.savedFiles.length, 2);
    assert.equal(result.filePath, result.savedFiles[0].filePath);
    assert.match(await fsp.readFile(result.filePath, "utf8"), /zh-CN/);
    assert.equal(calls.streams, 0);
    assert.equal(calls.ffmpeg, 0);
    assert.deepEqual(calls.media, []);
  }));

  await t.test("danmaku-only saves both XML and ASS", () => withFixture({
    task: { saveDanmaku: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.format, "xml");
    assert.deepEqual(result.savedFiles.map((file) => path.extname(file.fileName)), [".xml", ".ass"]);
    assert.equal(result.danmakuCount, 1);
    assert.equal(result.danmakuPath, path.dirname(result.savedFiles[0].filePath));
    assert.equal(calls.streams, 0);
  }));

  await t.test("unavailable subtitle listing preserves successful danmaku and reports warning", () => withFixture({
    subtitleListError: true, task: { saveSubtitles: true, saveDanmaku: true },
  }, async ({ execute }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.savedFiles.length, 2);
    assert.match(result.error, /字幕列表获取失败/);
    assert.doesNotMatch(result.error, /未找到可用的 B 站字幕/);
  }));

  await t.test("failed subtitle downloads preserve actual errors without claiming tracks are absent", () => withFixture({
    subtitleTrackError: true, task: { saveSubtitles: true, saveDanmaku: true },
  }, async ({ execute }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.deepEqual(result.savedFiles.map((file) => file.kind), ["danmaku", "danmaku"]);
    assert.match(result.error, /字幕「zh-CN」获取失败：HTTP 503/);
    assert.match(result.error, /字幕「en-US」获取失败：HTTP 503/);
    assert.doesNotMatch(result.error, /未找到可用的 B 站字幕/);

    await assert.rejects(() => execute({ id: "subtitle-only-failure", saveDanmaku: false }), (error) => {
      assert.match(error.message, /未能保存任何选中的资源/);
      assert.match(error.message, /字幕「zh-CN」获取失败：HTTP 503/);
      assert.match(error.message, /字幕「en-US」获取失败：HTTP 503/);
      assert.doesNotMatch(error.message, /未找到可用的 B 站字幕/);
      return true;
    });
  }));

  await t.test("empty resources fail instead of completing without a file", () => withFixture({
    tracks: [], emptyDanmaku: true, task: { saveSubtitles: true, saveDanmaku: true },
  }, async ({ execute }) => {
    await assert.rejects(execute, /未能保存任何选中的资源.*未找到可用的 B 站字幕.*没有可用弹幕/);
  }));

  await t.test("empty selection is rejected before service calls", () => withFixture({}, async ({ execute, calls }) => {
    await assert.rejects(execute, /至少选择一种下载内容/);
    assert.equal(calls.streams, 0);
    assert.equal(calls.ffmpeg, 0);
  }));

  await t.test("audio with subtitles never downloads the video stream", () => withFixture({
    task: { saveAudio: true, saveSubtitles: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.format, "m4a");
    assert.equal(result.savedFiles.length, 3);
    assert.deepEqual(calls.media, ["https://fixture/audio"]);
    assert.equal(calls.streamRequest.audioOnly, true);
  }));

  await t.test("video, independent audio, all SRTs and danmaku share one audio fetch", () => withFixture({
    tracks: ["zh-CN", "en-US", "ja-JP", "fr-FR"],
    task: { downloadVideo: true, saveAudio: true, saveSubtitles: true, saveDanmaku: true, embedSubtitles: true, embedDanmaku: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.format, "mkv");
    assert.equal(result.savedFiles.length, 7);
    assert.equal(result.subtitleCount, 3);
    assert.equal(calls.mkv[0].subtitles.length, 4);
    assert.equal(calls.media.filter((url) => url.endsWith("audio")).length, 1);
    assert.equal(calls.media.filter((url) => url.endsWith("video")).length, 1);
    assert.equal(result.error, null);
    await Promise.all(result.savedFiles.map((file) => fsp.access(file.filePath)));
  }));

  await t.test("silent video continues with a missing independent audio warning", () => withFixture({
    noAudio: true, task: { downloadVideo: true, saveAudio: true },
  }, async ({ execute }) => {
    const result = await execute();
    assert.equal(result.format, "mp4");
    assert.match(result.fileName, /^无声-/);
    assert.match(result.error, /未保存独立音频/);
    assert.deepEqual(result.savedFiles, []);
  }));

  await t.test("failed MKV and MP4 publish fragments with truthful warnings", () => withFixture({
    mergeError: true, task: { downloadVideo: true, saveSubtitles: true, embedSubtitles: true },
  }, async ({ execute }) => {
    const result = await execute();
    assert.equal(result.format, "m4s");
    assert.equal(result.subtitleCount, 0);
    assert.ok(result.videoFilePath);
    assert.ok(result.audioFilePath);
    assert.match(result.error, /未内嵌到视频/);
    assert.match(result.error, /已分别保存音视频分片/);
    assert.doesNotMatch(result.error, /已按 MP4 保存/);
    assert.match(await fsp.readFile(result.filePath, "utf8"), /^video$/);
  }));

  await t.test("lossless audio without ffmpeg keeps a truthful m4s extension", () => withFixture({
    ffmpegAvailable: false, audioKind: "flac", task: { saveAudio: true },
  }, async ({ execute }) => {
    const result = await execute();
    assert.equal(result.format, "m4s");
    assert.match(result.fileName, /\.m4s$/);
    assert.match(result.error, /Hi-Res/);
  }));

  await t.test("cancellation after an earlier save removes all published outputs", () => withFixture({
    abortOnCopy: 2, task: { saveSubtitles: true },
  }, async ({ execute, downloadDir }) => {
    await assert.rejects(execute);
    assert.deepEqual(await fsp.readdir(path.join(downloadDir, "字幕")), []);
    assert.ok((await fsp.readdir(path.join(downloadDir, ".tmp", "test-task"))).length > 0);
  }));

  await t.test("cancellation while saving subtitles also rolls back the published video", () => withFixture({
    abortOnCopy: 2, task: { downloadVideo: true, saveSubtitles: true },
  }, async ({ execute, downloadDir }) => {
    await assert.rejects(execute);
    const entries = await fsp.readdir(downloadDir, { withFileTypes: true });
    assert.deepEqual(entries.filter((entry) => entry.isFile()), []);
    assert.deepEqual(await fsp.readdir(path.join(downloadDir, "字幕")), []);
  }));

  await t.test("concurrent same-name saves never overwrite each other", () => withFixture({
    task: { saveSubtitles: true },
  }, async ({ execute }) => {
    const [first, second] = await Promise.all([execute({ id: "first" }), execute({ id: "second" })]);
    assert.notEqual(first.filePath, second.filePath);
    assert.ok([first.fileName, second.fileName].some((name) => /\(2\)/.test(name)));
    assert.equal(await fsp.readFile(first.filePath, "utf8"), await fsp.readFile(second.filePath, "utf8"));
  }));
});
