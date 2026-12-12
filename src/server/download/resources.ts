import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { DANMAKU_FOLDER_NAME } from "@/lib/constants";
import { normalizeSubtitleLangs } from "@/lib/subtitle-selection";
import type { AppSettings, DownloadTask, SavedTaskFile } from "@/lib/types";
import { buildDanmakuAss, fetchVideoDanmaku } from "../bili/danmaku";
import { cuesToSrt, downloadSubtitleCues, getVideoSubtitles, subtitleLanguageCode } from "../bili/subtitles";
import type { MkvSubtitleInput } from "../ffmpeg";
import { reserveOutputPath, sanitizeFileName } from "./naming";

const MAX_EMBED_SUBTITLES = 3;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 排他复制防止并发下载覆盖；保留临时源文件，暂停后仍能继续。 */
export async function saveOutputFile(
  source: string,
  dir: string,
  fileName: string,
  signal: AbortSignal,
): Promise<Omit<SavedTaskFile, "kind">> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    signal.throwIfAborted();
    const target = await reserveOutputPath(dir, sanitizeFileName(fileName));
    let copied = false;
    try {
      await fs.copyFile(source, target.filePath, constants.COPYFILE_EXCL);
      copied = true;
      const size = (await fs.stat(target.filePath)).size;
      if (size <= 0) throw new Error("保存的文件为空：" + fileName);
      signal.throwIfAborted();
      return { filePath: target.filePath, fileName: target.fileName, fileSize: size };
    } catch (error) {
      if (copied) await fs.rm(target.filePath, { force: true }).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("同名文件过多，无法保存：" + fileName);
}

export async function saveResourceFile(
  source: string,
  dir: string,
  fileName: string,
  kind: SavedTaskFile["kind"],
  signal: AbortSignal,
): Promise<SavedTaskFile> {
  return { ...await saveOutputFile(source, dir, fileName, signal), kind };
}

/** 字幕/弹幕仅获取一次，独立保存与内嵌共用临时文件；不依赖音视频取流。 */
export async function prepareTaskResources(options: {
  task: DownloadTask;
  settings: AppSettings;
  aid: number;
  duration: number;
  tmpDir: string;
  canEmbed: boolean;
  signal: AbortSignal;
}) {
  const { task, settings, aid, duration, tmpDir, canEmbed, signal } = options;
  const warnings: string[] = [];
  const subtitles: MkvSubtitleInput[] = [];
  const files: Array<{ source: string; suffix: string; kind: "subtitle" | "danmaku"; folder: string }> = [];
  const embedSubtitles = task.downloadVideo && task.embedSubtitles;
  const embedDanmaku = task.downloadVideo && task.embedDanmaku;
  if (embedSubtitles && !canEmbed) warnings.push("ffmpeg 不可用或合并已关闭，无法内嵌字幕");
  if (embedDanmaku && !canEmbed) warnings.push("ffmpeg 不可用或合并已关闭，无法内嵌弹幕");

  if (task.saveSubtitles || (embedSubtitles && canEmbed)) {
    let tracks: Awaited<ReturnType<typeof getVideoSubtitles>> = [];
    let listingFailed = false;
    try {
      if (aid <= 0) throw new Error("缺少视频 aid");
      tracks = await getVideoSubtitles({ aid, cid: task.cid, cookie: settings.cookie, signal, throwOnError: true });
    } catch (error) {
      signal.throwIfAborted();
      listingFailed = true;
      warnings.push("字幕列表获取失败：" + message(error));
    }
    signal.throwIfAborted();
    const normalizedRequested = task.saveSubtitles ? normalizeSubtitleLangs(task.subtitleLangs) : [];
    const requestedLangs = normalizedRequested.length > 0 ? new Set(normalizedRequested) : null;
    // 单独保存支持按语言过滤（缺省/null 保存全部可用语言）；内嵌仍最多三条，保持原有行为。
    const saveTracks = !task.saveSubtitles
      ? []
      : requestedLangs !== null
        ? tracks.filter((track) => requestedLangs.has(track.lang))
        : tracks;
    const embedTracks = embedSubtitles && canEmbed ? tracks.slice(0, MAX_EMBED_SUBTITLES) : [];
    const saveTrackSet = new Set(saveTracks);
    const embedTrackSet = new Set(embedTracks);
    const selected = tracks.filter((track) => embedTrackSet.has(track) || saveTrackSet.has(track));

    for (let index = 0; index < selected.length; index += 1) {
      const track = selected[index];
      try {
        const srt = cuesToSrt(await downloadSubtitleCues(track, settings.cookie, signal));
        signal.throwIfAborted();
        if (!srt.trim()) throw new Error("字幕内容为空");
        const source = path.join(tmpDir, "subtitle-" + index + ".srt");
        await fs.writeFile(source, srt, "utf8");
        if (embedTrackSet.has(track) && subtitles.length < MAX_EMBED_SUBTITLES) {
          subtitles.push({ path: source, language: subtitleLanguageCode(track.lang), title: track.label || track.lang });
        }
        if (saveTrackSet.has(track)) {
          files.push({ source, suffix: "." + sanitizeFileName(track.lang) + ".srt", kind: "subtitle", folder: "字幕" });
        }
      } catch (error) {
        signal.throwIfAborted();
        warnings.push("字幕「" + track.label + "」获取失败：" + message(error));
      }
    }
    if (!listingFailed) {
      if (tracks.length === 0) {
        warnings.push("未找到可用的 B 站字幕（部分字幕需登录后获取）");
      } else if (task.saveSubtitles && requestedLangs !== null) {
        const missingLangs = [...requestedLangs].filter((lang) => !tracks.some((track) => track.lang === lang));
        if (saveTracks.length === 0) {
          warnings.push("未找到所选语言的字幕（已请求：" + [...requestedLangs].join("、") + "）");
        } else if (missingLangs.length > 0) {
          warnings.push("部分所选字幕语言不可用：" + missingLangs.join("、"));
        }
      }
    }
  }

  let danmakuCount = 0;
  let danmakuSubtitle: MkvSubtitleInput | null = null;
  if (task.saveDanmaku || (embedDanmaku && canEmbed)) {
    try {
      const danmaku = await fetchVideoDanmaku({ cid: task.cid, cookie: settings.cookie, signal });
      signal.throwIfAborted();
      danmakuCount = danmaku.entries.length;
      if (danmakuCount === 0) {
        warnings.push("该视频没有可用弹幕");
      } else {
        const assPath = path.join(tmpDir, "danmaku.ass");
        await fs.writeFile(assPath, buildDanmakuAss(danmaku.entries, {
          fontSize: settings.danmakuFontSize, opacity: settings.danmakuOpacity, duration,
        }), "utf8");
        if (embedDanmaku && canEmbed) {
          danmakuSubtitle = { path: assPath, language: "chi", title: "弹幕", codec: "ass" };
        }
        if (task.saveDanmaku) {
          const xmlPath = path.join(tmpDir, "danmaku.xml");
          await fs.writeFile(xmlPath, danmaku.xml, "utf8");
          files.push(
            { source: xmlPath, suffix: ".xml", kind: "danmaku", folder: DANMAKU_FOLDER_NAME },
            { source: assPath, suffix: ".ass", kind: "danmaku", folder: DANMAKU_FOLDER_NAME },
          );
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      warnings.push("弹幕获取失败：" + message(error));
    }
  }
  signal.throwIfAborted();

  return {
    subtitles,
    danmakuSubtitle,
    warnings,
    async save(dir: string, fileName: string, onSaved?: (file: SavedTaskFile) => void) {
      const savedFiles: SavedTaskFile[] = [];
      const base = path.parse(fileName).name;
      for (const file of files) {
        try {
          const saved = await saveResourceFile(file.source, path.join(dir, file.folder), base + file.suffix, file.kind, signal);
          savedFiles.push(saved);
          onSaved?.(saved);
        } catch (error) {
          signal.throwIfAborted();
          warnings.push((file.kind === "subtitle" ? "字幕" : "弹幕") + "保存失败：" + message(error));
        }
      }
      const danmakuFile = savedFiles.find((file) => file.kind === "danmaku");
      return { savedFiles, danmakuCount, danmakuPath: danmakuFile ? path.dirname(danmakuFile.filePath) : null };
    },
  };
}
