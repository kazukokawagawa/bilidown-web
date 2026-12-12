/* Run with: node --test scripts/test-download-worker.cjs */
/* eslint-disable @typescript-eslint/no-require-imports -- This CommonJS harness compiles TypeScript with an isolated require function. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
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
  const calls = { streams: 0, ffmpeg: 0, media: [], mkv: [], remux: [], audioExtracts: [], copies: 0, subtitleCues: [], youtubeCommand: null, youtubeSubtitleCommand: null, twitterCommand: null };
  const tracks = options.tracks ?? ["zh-CN", "en-US"];
  const settings = {
    downloadDir, namingTemplate: "{title}", listFolder: true, downloadThreads: 1,
    mergeWithFfmpeg: options.mergeWithFfmpeg ?? true, ffmpegPath: "ffmpeg", ytDlpPath: "yt-dlp-fixture", cookie: {},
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
  mock("youtube/yt-dlp", { resolveYtDlpCommand: (configuredPath) => configuredPath || "yt-dlp" });
  mocks.set("node:child_process", {
    spawn: (command, args) => {
      const subtitleOnly = args.includes("--skip-download") && args.includes("--write-subs");
      if (subtitleOnly) calls.youtubeSubtitleCommand = { command, args };
      else if (args.at(-1)?.startsWith("https://x.com/i/status/")) calls.twitterCommand = { command, args };
      else calls.youtubeCommand = { command, args };
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      const outputIndex = args.indexOf("--output");
      const outputExtension = options.outputExtension ?? "mp4";
      const outputPath = args[outputIndex + 1].replace("%(ext)s", outputExtension);
      setImmediate(async () => {
        await fsp.mkdir(path.dirname(outputPath), { recursive: true });
        if (subtitleOnly) {
          for (const subtitle of options.subtitleFiles ?? []) {
            await fsp.writeFile(path.join(path.dirname(outputPath), "youtube." + subtitle.language + "." + subtitle.extension), subtitle.content);
          }
        } else {
          await fsp.writeFile(outputPath, "youtube-fixture-" + outputExtension);
        }
        let ended = 0;
        const close = () => {
          ended += 1;
          if (ended === 2) {
            const exitCode = subtitleOnly ? options.ytDlpSubtitleExitCode ?? 0 : options.ytDlpExitCode ?? 0;
            child.emit("close", exitCode);
          }
        };
        child.stdout.end(subtitleOnly ? "" : `__BILIDOWN_PROGRESS__${outputPath}|19|19\n__BILIDOWN_FILE__${outputPath}\n`, close);
        child.stderr.end(subtitleOnly ? options.ytDlpSubtitleStderr ?? "" : options.ytDlpStderr ?? "", close);
      });
      return child;
    },
  });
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
      calls.subtitleCues.push(track.lang);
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

  await t.test("X queue downloads through yt-dlp and persists the completed media", () => withFixture({
    task: {
      source: "twitter", bvid: "1987654321098765432", aid: 0, cid: 0, page: 1,
      title: "X video", partTitle: "X video", qn: 0, qualityName: "最佳画质", downloadVideo: true,
    },
  }, async ({ execute, calls, downloadDir }) => {
    const result = await execute();
    assert.equal(calls.streams, 0);
    assert.equal(calls.ffmpeg, 0);
    assert.equal(calls.twitterCommand.command, "yt-dlp-fixture");
    const args = calls.twitterCommand.args;
    assert.equal(args[args.indexOf("--format") + 1], "best[ext=mp4]/best");
    assert.equal(args.at(-1), "https://x.com/i/status/1987654321098765432");
    assert.equal(result.status, "completed");
    assert.equal(result.format, "mp4");
    assert.equal(result.fileName, "X video.mp4");
    assert.deepEqual(await fsp.readFile(result.filePath, "utf8"), "youtube-fixture-mp4");
    assert.deepEqual((await fsp.readdir(downloadDir)).filter((name) => name !== ".tmp"), [result.fileName]);
  }));

  await t.test("X queue preserves a yt-dlp WebM output extension", () => withFixture({
    outputExtension: "webm",
    task: { source: "twitter", bvid: "1987654321098765432", aid: 0, cid: 0, qn: 0, downloadVideo: true },
  }, async ({ execute }) => {
    const result = await execute();
    assert.equal(result.format, "webm");
    assert.equal(path.extname(result.fileName), ".webm");
  }));

  await t.test("X queue rejects malformed IDs before starting yt-dlp", () => withFixture({
    task: { source: "twitter", bvid: "bad-id", aid: 0, cid: 0, qn: 0, downloadVideo: true },
  }, async ({ execute, calls }) => {
    await assert.rejects(execute(), /X（Twitter）视频 ID 格式无效/);
    assert.equal(calls.twitterCommand, null);
  }));

  await t.test("YouTube queue uses the selected exact format ID and MP4 container", () => withFixture({
    task: {
      source: "youtube", bvid: "AqI97zHMoQw", aid: 0, cid: 0, page: 1, qn: 720,
      qualityName: "720p（H.264 + AAC）", ytDlpFormatId: "232+140", downloadVideo: true,
    },
  }, async ({ execute, calls, downloadDir, task }) => {
    const result = await execute();
    assert.equal(calls.streams, 0);
    assert.equal(calls.youtubeCommand.command, "yt-dlp-fixture");
    const args = calls.youtubeCommand.args;
    const selectedFormat = args[args.indexOf("--format") + 1];
    assert.equal(selectedFormat, "232+140", "the exact format selected by the client is persisted and used");
    const progressTemplate = args[args.indexOf("--progress-template") + 1];
    assert.ok(progressTemplate.includes("%(progress.total_bytes)s"), "YouTube progress should use the actual total size");
    assert.ok(!progressTemplate.includes("%(progress.total_bytes_estimate)s"), "estimated size must not drive the determinate bar");
    assert.equal(args[args.indexOf("--merge-output-format") + 1], "mp4");
    assert.equal(result.status, "completed");
    assert.equal(result.format, "mp4");
    assert.equal(result.qn, 720);
    assert.equal(result.qualityName, task.qualityName);
    assert.equal(result.fileSize, Buffer.byteLength("youtube-fixture-mp4"));
    assert.equal(path.extname(result.filePath), ".mp4");
    assert.deepEqual(await fsp.readFile(result.filePath, "utf8"), "youtube-fixture-mp4");
    assert.deepEqual((await fsp.readdir(downloadDir)).filter((name) => name !== ".tmp"), [result.fileName]);
  }));
  await t.test("YouTube reports when the selected resolution disappeared after refresh", () => withFixture({
    ytDlpExitCode: 1,
    ytDlpStderr: "ERROR: Requested format is not available",
    task: { source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 480, ytDlpFormatId: "231+140", downloadVideo: true },
  }, async ({ execute }) => {
    await assert.rejects(execute(), /YouTube 当前已无法提供所选 480p 清晰度，请回到解析页重新加载格式列表后重试/);
  }));
  await t.test("YouTube split streams fail clearly when ffmpeg merging is disabled", () => withFixture({
    mergeWithFfmpeg: false,
    task: { source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, ytDlpFormatId: "232+140", downloadVideo: true },
  }, async ({ execute, calls }) => {
    await assert.rejects(execute(), /开启 FFmpeg 合并/);
    assert.equal(calls.youtubeCommand, null);
  }));
  await t.test("YouTube format selector is validated before launching yt-dlp", () => withFixture({
    task: { source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, ytDlpFormatId: "bestvideo+https://bad", downloadVideo: true },
  }, async ({ execute, calls }) => {
    await assert.rejects(execute(), /格式信息已失效/);
    assert.equal(calls.youtubeCommand, null);
  }));

  await t.test("YouTube can download a native M4A audio-only format without FFmpeg", () => withFixture({
    outputExtension: "m4a",
    task: { source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 0, qualityName: "仅音频", ytDlpFormatId: "140", downloadVideo: false, saveAudio: true, audioOnly: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    const args = calls.youtubeCommand.args;
    assert.equal(args[args.indexOf("--format") + 1], "140");
    assert.equal(args.includes("--merge-output-format"), false);
    assert.equal(result.status, "completed");
    assert.equal(result.format, "m4a");
    assert.equal(result.qn, 0);
    assert.equal(path.extname(result.filePath), ".m4a");
    assert.equal(await fsp.readFile(result.filePath, "utf8"), "youtube-fixture-m4a");
    assert.equal(calls.ffmpeg, 0);
  }));

  await t.test("YouTube can save manual and automatic subtitle sidecars with MKV output", () => withFixture({
    outputExtension: "mkv",
    subtitleFiles: [
      { language: "en", extension: "vtt", content: "WEBVTT\n" },
      { language: "zh-Hans", extension: "srt", content: "1\n00:00:00,000 --> 00:00:01,000\n字幕\n" },
    ],
    task: { source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, ytDlpFormatId: "232+140", youtubeContainer: "mkv", downloadVideo: true, saveAudio: false, saveSubtitles: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    const args = calls.youtubeCommand.args;
    const subtitleArgs = calls.youtubeSubtitleCommand.args;
    assert.equal(args[args.indexOf("--merge-output-format") + 1], "mkv");
    assert.equal(args[args.indexOf("--remux-video") + 1], "mkv");
    assert.equal(args.includes("--write-subs"), false, "subtitle errors must not abort the media download");
    assert.ok(subtitleArgs.includes("--skip-download"));
    assert.equal(subtitleArgs.includes("--ignore-errors"), false, "a 429 should stop further subtitle requests");
    assert.ok(subtitleArgs.includes("--write-subs"));
    assert.ok(subtitleArgs.includes("--write-auto-subs"));
    assert.equal(subtitleArgs[subtitleArgs.indexOf("--sub-langs") + 1], "all");
    assert.equal(result.format, "mkv");
    assert.equal(path.extname(result.filePath), ".mkv");
    assert.equal(result.savedFiles.length, 2);
    assert.deepEqual(result.savedFiles.map((file) => path.extname(file.fileName)).sort(), [".srt", ".vtt"]);
    assert.ok(result.savedFiles.some((file) => file.fileName === "Example.en.vtt"));
    assert.ok(result.savedFiles.some((file) => file.fileName === "Example.zh-Hans.srt"));
  }));
  await t.test("YouTube video succeeds and reports a subtitle HTTP 429 as a warning", () => withFixture({
    ytDlpSubtitleExitCode: 1,
    ytDlpSubtitleStderr: "ERROR: Unable to download video subtitles for 'ab-en': HTTP Error 429: Too Many Requests",
    task: { source: "youtube", bvid: "AqI97zHMoQw", cid: 0, qn: 720, ytDlpFormatId: "232+140", downloadVideo: true, saveAudio: false, saveSubtitles: true },
  }, async ({ execute, calls }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.match(result.error, /视频已下载.*HTTP 429/);
    assert.ok(await fsp.stat(result.filePath));
    assert.ok(calls.youtubeCommand);
    assert.ok(calls.youtubeSubtitleCommand);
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

  await t.test("subtitle-only single language selection only fetches and writes the chosen track", () => withFixture({
    tracks: ["zh-CN", "en-US", "ai-ja"],
    task: { saveSubtitles: true, subtitleLangs: ["en-US"] },
  }, async ({ execute, calls, downloadDir }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.format, "srt");
    assert.equal(result.savedFiles.length, 1);
    assert.equal(result.savedFiles[0].fileName, "Example.en-US.srt");
    assert.deepEqual(await fsp.readdir(path.join(downloadDir, "字幕")), ["Example.en-US.srt"]);
    assert.deepEqual(calls.subtitleCues, ["en-US"]);
    assert.match(await fsp.readFile(result.savedFiles[0].filePath, "utf8"), /en-US/);
  }));

  await t.test("subtitle-only partial multi-language selection saves only selected tracks", () => withFixture({
    tracks: ["zh-CN", "en-US", "ai-ja", "ai-ko"],
    task: { saveSubtitles: true, subtitleLangs: ["zh-CN", "ai-ja"] },
  }, async ({ execute, calls, downloadDir }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.savedFiles.length, 2);
    assert.deepEqual(result.savedFiles.map((file) => file.fileName), ["Example.zh-CN.srt", "Example.ai-ja.srt"]);
    assert.deepEqual((await fsp.readdir(path.join(downloadDir, "字幕"))).sort(), ["Example.ai-ja.srt", "Example.zh-CN.srt"]);
    assert.deepEqual(calls.subtitleCues, ["zh-CN", "ai-ja"]);
  }));

  await t.test("subtitle-only explicit full selection downloads all tracks", () => withFixture({
    tracks: ["zh-CN", "en-US", "ai-ja"],
    task: { saveSubtitles: true, subtitleLangs: ["zh-CN", "en-US", "ai-ja"] },
  }, async ({ execute, calls, downloadDir }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.savedFiles.length, 3);
    assert.deepEqual(
      (await fsp.readdir(path.join(downloadDir, "字幕"))).sort(),
      ["Example.ai-ja.srt", "Example.en-US.srt", "Example.zh-CN.srt"],
    );
    assert.deepEqual(calls.subtitleCues, ["zh-CN", "en-US", "ai-ja"]);
  }));

  await t.test("subtitle-only rejects when none of the selected languages exist", () => withFixture({
    tracks: ["zh-CN", "en-US"],
    task: { saveSubtitles: true, subtitleLangs: ["ja-JP"] },
  }, async ({ execute, calls, downloadDir }) => {
    await assert.rejects(execute, /未能保存任何选中的资源.*未找到所选语言的字幕/);
    assert.deepEqual(calls.subtitleCues, []);
    const subtitleDirEntries = await fsp.readdir(path.join(downloadDir, "字幕")).catch(() => []);
    assert.deepEqual(subtitleDirEntries, []);
  }));

  await t.test("subtitle-only completes with warning when some selected languages are missing", () => withFixture({
    tracks: ["zh-CN", "en-US"],
    task: { saveSubtitles: true, subtitleLangs: ["zh-CN", "ja-JP"] },
  }, async ({ execute, calls, downloadDir }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.savedFiles.length, 1);
    assert.equal(result.savedFiles[0].fileName, "Example.zh-CN.srt");
    assert.match(result.error, /ja-JP/);
    assert.deepEqual(await fsp.readdir(path.join(downloadDir, "字幕")), ["Example.zh-CN.srt"]);
    assert.deepEqual(calls.subtitleCues, ["zh-CN"]);
  }));

  await t.test("video with embedded subtitles still respects selective separate SRT saving", () => withFixture({
    tracks: ["zh-CN", "en-US", "ja-JP"],
    task: { downloadVideo: true, embedSubtitles: true, saveSubtitles: true, subtitleLangs: ["en-US"] },
  }, async ({ execute, calls, downloadDir }) => {
    const result = await execute();
    assert.equal(result.status, "completed");
    assert.equal(result.format, "mkv");
    assert.equal(result.subtitleCount, 3);
    assert.equal(calls.mkv[0].subtitles.length, 3);
    assert.equal(result.savedFiles.length, 1);
    assert.equal(result.savedFiles[0].fileName, "Example.en-US.srt");
    assert.deepEqual(await fsp.readdir(path.join(downloadDir, "字幕")), ["Example.en-US.srt"]);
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
