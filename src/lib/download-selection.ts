import type { DownloadSelection } from "./types";

/** 新选项优先；旧任务/旧 API 请求继续按 audioOnly 推导。 */
export function getDownloadSelection(
  input: Partial<DownloadSelection> & { audioOnly?: boolean },
): DownloadSelection {
  return {
    downloadVideo: input.downloadVideo ?? !input.audioOnly,
    saveAudio: input.saveAudio ?? Boolean(input.audioOnly),
    saveSubtitles: input.saveSubtitles ?? false,
    saveDanmaku: input.saveDanmaku ?? false,
  };
}

export function hasDownloadSelection(selection: DownloadSelection): boolean {
  return selection.downloadVideo || selection.saveAudio || selection.saveSubtitles || selection.saveDanmaku;
}

export function downloadSelectionLabel(selection: DownloadSelection): string {
  return [
    selection.downloadVideo && "视频（含音轨）",
    selection.saveAudio && "独立音频",
    selection.saveSubtitles && "字幕 SRT",
    selection.saveDanmaku && "弹幕 XML / ASS",
  ].filter(Boolean).join("、");
}
