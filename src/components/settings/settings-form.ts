import { DEFAULT_SETTINGS } from "@/lib/constants";
import type { AppSettings, PublicSettings } from "@/lib/types";

/** 设置页允许编辑的字段（不含服务端维护的 cookie） */
export type SettingsFormState = Pick<
  AppSettings,
  | "downloadDir"
  | "namingTemplate"
  | "maxConcurrent"
  | "defaultQn"
  | "defaultAudioQualityId"
  | "preferCodec"
  | "mergeWithFfmpeg"
  | "ffmpegPath"
  | "ytDlpPath"
  | "proxy"
  | "theme"
  | "clipboardWatch"
  | "autoCheckUpdate"
  | "saveTaskHistory"
  | "deleteTempAfterMerge"
  | "downloadThreads"
  | "embedSubtitles"
  | "listFolder"
  | "embedDanmaku"
  | "saveDanmaku"
  | "danmakuFontSize"
  | "danmakuOpacity"
>;

export function toSettingsForm(settings: AppSettings | PublicSettings): SettingsFormState {
  return {
    downloadDir: settings.downloadDir,
    namingTemplate: settings.namingTemplate,
    maxConcurrent: settings.maxConcurrent,
    defaultQn: settings.defaultQn,
    defaultAudioQualityId: settings.defaultAudioQualityId,
    preferCodec: settings.preferCodec,
    mergeWithFfmpeg: settings.mergeWithFfmpeg,
    ffmpegPath: settings.ffmpegPath,
    ytDlpPath: settings.ytDlpPath,
    proxy: settings.proxy,
    theme: settings.theme,
    clipboardWatch: settings.clipboardWatch,
    autoCheckUpdate: settings.autoCheckUpdate,
    saveTaskHistory: settings.saveTaskHistory,
    deleteTempAfterMerge: settings.deleteTempAfterMerge,
    downloadThreads: settings.downloadThreads,
    embedSubtitles: settings.embedSubtitles,
    listFolder: settings.listFolder,
    embedDanmaku: settings.embedDanmaku,
    saveDanmaku: settings.saveDanmaku,
    danmakuFontSize: settings.danmakuFontSize,
    danmakuOpacity: settings.danmakuOpacity,
  };
}

export function defaultSettingsForm(): SettingsFormState {
  return toSettingsForm(DEFAULT_SETTINGS);
}
