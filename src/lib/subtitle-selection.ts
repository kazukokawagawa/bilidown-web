import type { SubtitleTrack } from "./types";

export type SubtitleReconcileMode = "initial" | "target-change" | "preserve";

/** 排序权重（与服务端 src/server/bili/subtitles.ts 保持一致）：人工中文 < 人工其他 < AI 中文 < AI 其他。 */
function subtitleRank(track: SubtitleTrack): number {
  const lang = track.lang.toLowerCase();
  const chinese = lang.startsWith("zh") || lang.startsWith("ai-zh");
  return (track.ai ? 2 : 0) + (chinese ? 0 : 1);
}

/** 清洗并去重字幕语言标识列表（去空白、去空项、保序）。 */
export function normalizeSubtitleLangs(langs: readonly string[] | null | undefined): string[] {
  if (!langs) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of langs) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * 合并多个分P/剧集的字幕轨道列表：
 * - 按 lang 去重（同一语言优先保留非 AI 轨道）
 * - 按人工中文 < 人工其他 < AI 中文 < AI 其他排序
 */
export function mergeSubtitleTracks(trackLists: ReadonlyArray<readonly SubtitleTrack[]>): SubtitleTrack[] {
  const byLang = new Map<string, SubtitleTrack>();
  for (const list of trackLists) {
    for (const raw of list) {
      const lang = raw.lang.trim();
      if (!lang) continue;
      const track: SubtitleTrack = lang === raw.lang ? raw : { ...raw, lang };
      const existing = byLang.get(lang);
      if (!existing || (existing.ai && !track.ai)) {
        byLang.set(lang, track);
      }
    }
  }
  return [...byLang.values()].sort((a, b) => subtitleRank(a) - subtitleRank(b));
}

/** 初始默认选择：仅预选排序最高的主字幕（1 条），避免一次勾选 10+ 条 AI 翻译字幕。 */
export function defaultSubtitleSelection(tracks: readonly SubtitleTrack[]): string[] {
  return tracks.length > 0 ? [tracks[0].lang] : [];
}

/**
 * 在不同生命周期下协调当前已选字幕语言：
 * - "initial"：使用 defaultSubtitleSelection(tracks)
 * - "preserve"：仅保留新 tracks 中仍存在的语言（[] 保持 []，不覆盖用户显式清空）
 * - "target-change"：若用户此前显式清空（currentLangs 为空）则保持 []；否则保留仍存在的语言，仅在全都不存在时回退到 defaultSubtitleSelection(tracks)
 */
export function reconcileSubtitleSelection(
  tracks: readonly SubtitleTrack[],
  currentLangs: readonly string[],
  mode: SubtitleReconcileMode,
): string[] {
  if (mode === "initial") return defaultSubtitleSelection(tracks);
  const normalized = normalizeSubtitleLangs(currentLangs);
  if (normalized.length === 0) return [];
  const available = new Set(tracks.map((track) => track.lang));
  const kept = normalized.filter((lang) => available.has(lang));
  if (mode === "preserve") return kept;
  return kept.length > 0 ? kept : defaultSubtitleSelection(tracks);
}

/** 切换单条字幕语言的选中状态，并按 tracks 展示顺序返回。 */
export function toggleSubtitleLang(
  selected: readonly string[],
  lang: string,
  tracks: readonly SubtitleTrack[],
): string[] {
  const target = lang.trim();
  const next = new Set(normalizeSubtitleLangs(selected));
  if (next.has(target)) {
    next.delete(target);
  } else if (target && tracks.some((track) => track.lang === target)) {
    next.add(target);
  }
  return tracks.filter((track) => next.has(track.lang)).map((track) => track.lang);
}

/** 全选 / 全不选（返回去重后的 tracks 语言列表或空数组）。 */
export function toggleAllSubtitleLangs(checked: boolean, tracks: readonly SubtitleTrack[]): string[] {
  return checked ? normalizeSubtitleLangs(tracks.map((track) => track.lang)) : [];
}

/** 格式化下载摘要面板中展示的字幕语言概览文案。 */
export function formatSubtitleSelectionSummary(
  tracks: readonly SubtitleTrack[],
  selectedLangs: readonly string[],
): string {
  const selectedSet = new Set(normalizeSubtitleLangs(selectedLangs));
  if (selectedSet.size === 0 || tracks.length === 0) return "";
  const selectedTracks = tracks.filter((track) => selectedSet.has(track.lang));
  if (selectedTracks.length === 0) return "";
  const labelOf = (track: SubtitleTrack) => track.label.trim() || track.lang;
  if (selectedTracks.length === 1) return labelOf(selectedTracks[0]);
  if (selectedTracks.length === tracks.length) return `全部 ${tracks.length} 条语言`;
  if (selectedTracks.length === 2) return `${labelOf(selectedTracks[0])}、${labelOf(selectedTracks[1])}`;
  return `${labelOf(selectedTracks[0])}等 ${selectedTracks.length} 条（共 ${tracks.length} 条）`;
}
