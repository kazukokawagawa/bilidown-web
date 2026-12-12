"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, getErrorMessage } from "@/lib/api-client";
import { hasDownloadSelection } from "@/lib/download-selection";
import { extractDouyinUrl, extractTikTokUrl } from "@/lib/link-input";
import { collectSelectedItems, selectionKey } from "@/lib/selection";
import {
  mergeSubtitleTracks,
  reconcileSubtitleSelection,
  toggleAllSubtitleLangs,
  toggleSubtitleLang,
  type SubtitleReconcileMode,
} from "@/lib/subtitle-selection";
import type {
  AudioQualityOption,
  Codec,
  CollectionEpisode,
  CollectionSection,
  CreateTaskInput,
  DownloadSelection,
  DownloadTask,
  ParsedInput,
  QualityOption,
  StreamDetail,
  SubtitleTrack,
  VideoCollection,
  VideoFeatures,
  VideoInfo,
  VideoPage,
  VideoResponse,
} from "@/lib/types";

/** 来源未声明功能时的兼容默认值：与 B 站能力一致。 */
const DEFAULT_FEATURES: VideoFeatures = { video: true, audio: true, subtitles: true, danmaku: true };
const BVID_PATTERN = /^BV[0-9A-Za-z]{10}$/;
const SUBTITLE_FETCH_CONCURRENCY = 3;

interface SubtitleTarget {
  key: string;
  aid?: number;
  bvid?: string;
  cid: number;
}

function makeSubtitleTarget(bvid: string, aid: number, cid: number): SubtitleTarget | null {
  if (!Number.isInteger(cid) || cid <= 0) return null;
  const trimmedBvid = bvid.trim();
  const hasValidBvid = BVID_PATTERN.test(trimmedBvid);
  const hasValidAid = Number.isInteger(aid) && aid > 0;
  if (!hasValidBvid && !hasValidAid) return null;
  return {
    key: hasValidBvid ? `${trimmedBvid}:${cid}` : `aid:${aid}:${cid}`,
    aid: hasValidAid ? aid : undefined,
    bvid: hasValidBvid ? trimmedBvid : undefined,
    cid,
  };
}

function computeSubtitleTargets(
  video: VideoInfo | null,
  pages: VideoPage[],
  episodes: CollectionEpisode[],
): SubtitleTarget[] {
  if (!video || !(video.features?.subtitles ?? true)) return [];
  const targets = new Map<string, SubtitleTarget>();
  const addTarget = (bvid: string, aid: number, cid: number) => {
    const target = makeSubtitleTarget(bvid, aid, cid);
    if (target && !targets.has(target.key)) {
      targets.set(target.key, target);
    }
  };

  if (pages.length === 0 && episodes.length === 0) {
    const fallbackPage = firstPageOf(video);
    if (fallbackPage) {
      addTarget(video.bvid, video.aid, fallbackPage.cid);
    }
  } else {
    for (const page of pages) {
      addTarget(video.bvid, video.aid, page.cid);
    }
    for (const episode of episodes) {
      addTarget(episode.bvid, episode.aid, episode.cid);
    }
  }
  return Array.from(targets.values());
}

function uniqueCodecs(qualities: QualityOption[], qn: number): Codec[] {
  const codecs: Codec[] = [];
  for (const quality of qualities) {
    if (quality.qn === qn && !codecs.includes(quality.codec)) {
      codecs.push(quality.codec);
    }
  }
  return codecs;
}

function firstPageOf(video: VideoInfo): VideoPage | null {
  if (video.pages.length === 0) return null;
  const first = video.pages.find((page) => page.page === 1);
  return first ?? video.pages[0];
}

function sortPages(pages: VideoPage[]): VideoPage[] {
  return [...pages].sort((left, right) => left.page - right.page);
}

/** 按 sections 顺序展平合集剧集（全选/序号/去重都基于该顺序）。 */
function flattenEpisodes(sections: CollectionSection[]): CollectionEpisode[] {
  const episodes: CollectionEpisode[] = [];
  for (const section of sections) {
    for (const episode of section.episodes) {
      episodes.push(episode);
    }
  }
  return episodes;
}

function countEpisodes(collection: VideoCollection | null): number {
  if (!collection) return 0;
  let count = 0;
  for (const section of collection.sections) {
    count += section.episodes.length;
  }
  return count;
}

export interface UseVideoResult extends DownloadSelection {
  /** 输入框内容 */
  input: string;
  setInput: (value: string) => void;
  /** 已解析的视频信息（B 站 / 抖音共用同一结构） */
  video: VideoInfo | null;
  /** 当前来源实际支持的保存内容（未声明时全部支持） */
  features: VideoFeatures;
  parsed: ParsedInput | null;
  isLogin: boolean;
  /** 去重后的清晰度列表（高 -> 低） */
  qualityChoices: QualityOption[];
  /** 当前清晰度下可用的编码 */
  codecChoices: Codec[];
  /** 已勾选的分P（按页码升序） */
  selectedPages: VideoPage[];
  /** 已勾选的合集/番剧剧集（按 sections 展平顺序） */
  selectedEpisodes: CollectionEpisode[];
  /** 视频所属合集（ugc_season）或番剧 season 剧集列表；都没有为 null */
  collection: VideoCollection | null;
  /** 分P + 合集剧集的总勾选数 */
  totalSelected: number;
  /** 主分P（用于取流与预览），等于 selectedPages[0] ?? 第一个分P */
  selectedPage: VideoPage | null;
  selectedQn: number | null;
  selectedCodec: Codec | null;
  selectedStream: StreamDetail | null;
  /** 当前选择的音频质量 id（0 = 自动：按视频/仅音频模式选择最佳音轨） */
  audioQualityId: number;
  /** 可用音频质量列表（高 -> 低）；视频没有音频流时为空数组 */
  audioQualities: AudioQualityOption[];
  /** 实际选中的音频质量（来自最近一次取流响应；没有音轨时为 null） */
  selectedAudioQuality: AudioQualityOption | null;
  audioOnly: boolean;
  embedSubtitles: boolean;
  embedDanmaku: boolean;
  /** 设置项：列表下载时按列表名创建子文件夹（仅用于界面展示） */
  listFolder: boolean;
  /** 可用字幕轨道列表（开启「SRT 字幕」后按当前选择条目懒加载并合并） */
  subtitleTracks: SubtitleTrack[];
  subtitlesLoading: boolean;
  subtitlesError: string | null;
  /** 已选择的字幕语言标识列表 */
  selectedSubtitleLangs: string[];
  parsing: boolean;
  streamsLoading: boolean;
  creating: boolean;
  canDownload: boolean;
  parse: (value?: string) => Promise<VideoResponse | null>;
  togglePage: (page: number) => void;
  toggleAllPages: (checked: boolean) => void;
  toggleEpisode: (id: number) => void;
  toggleAllEpisodes: (checked: boolean) => void;
  selectQn: (qn: number) => void;
  selectCodec: (codec: Codec) => void;
  /** 选择音频质量（0 = 自动），并立即按当前清晰度/编码重新取流，刷新「实际音轨/预估大小」 */
  selectAudioQuality: (id: number) => void;
  setDownloadVideo: (value: boolean) => void;
  setSaveAudio: (value: boolean) => void;
  setSaveSubtitles: (value: boolean) => void;
  toggleSubtitle: (lang: string) => void;
  toggleAllSubtitles: (checked: boolean) => void;
  retrySubtitles: () => void;
  setEmbedSubtitles: (value: boolean) => void;
  setEmbedDanmaku: (value: boolean) => void;
  setSaveDanmaku: (value: boolean) => void;
  /** 为所有已勾选分P/合集剧集批量创建下载任务 */
  createDownloads: () => Promise<DownloadTask[]>;
}

export function useVideo(): UseVideoResult {
  const [input, setInputState] = useState("");
  const [video, setVideo] = useState<VideoInfo | null>(null);
  const [parsed, setParsed] = useState<ParsedInput | null>(null);
  const [isLogin, setIsLogin] = useState(false);
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [selectedStream, setSelectedStream] = useState<StreamDetail | null>(null);
  const [selectedQn, setSelectedQn] = useState<number | null>(null);
  const [selectedCodec, setSelectedCodec] = useState<Codec | null>(null);
  const [audioQualities, setAudioQualities] = useState<AudioQualityOption[]>([]);
  const [audioQualityId, setAudioQualityIdState] = useState(0);
  const [selectedPages, setSelectedPages] = useState<VideoPage[]>([]);
  const [selectedEpisodes, setSelectedEpisodes] = useState<CollectionEpisode[]>([]);
  const [downloadVideo, setDownloadVideoState] = useState(true);
  const [saveAudio, setSaveAudioState] = useState(false);
  const [saveSubtitles, setSaveSubtitlesState] = useState(false);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([]);
  const [subtitlesLoading, setSubtitlesLoading] = useState(false);
  const [subtitlesError, setSubtitlesError] = useState<string | null>(null);
  const [selectedSubtitleLangs, setSelectedSubtitleLangs] = useState<string[]>([]);
  const audioOnly = !downloadVideo && saveAudio;
  const needsMedia = downloadVideo || saveAudio;
  const [embedSubtitles, setEmbedSubtitles] = useState(false);
  const [embedDanmaku, setEmbedDanmaku] = useState(false);
  const [saveDanmaku, setSaveDanmaku] = useState(false);
  const [listFolder, setListFolder] = useState(true);
  const [parsing, setParsing] = useState(false);
  const [streamsLoading, setStreamsLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  /** 当前来源实际支持的保存内容；未声明时全部可用 */
  const features = video?.features ?? DEFAULT_FEATURES;

  const inputRef = useRef("");
  const parseSeq = useRef(0);
  const streamsSeq = useRef(0);
  const subtitlesSeq = useRef(0);
  const subtitleCacheRef = useRef<Map<string, SubtitleTrack[]>>(new Map());
  const loadedTargetKeyRef = useRef<string | null>(null);
  const hasCustomSubtitleSelectionRef = useRef(false);
  /** 当前已为哪个 cid 取过流；只有主分P cid 变化时才重新请求 */
  const streamsCidRef = useRef<number | null>(null);
  /** 设置页的默认清晰度/编码/音频质量与弹幕开关，解析时作为初值 */
  const defaultsRef = useRef<{
    qn: number | null;
    codec: Codec | null;
    /** 设置页的默认音频质量 id（0 = 自动） */
    audioQualityId: number;
    embedSubtitles: boolean;
    embedDanmaku: boolean;
    saveDanmaku: boolean;
  }>({
    qn: null,
    codec: null,
    audioQualityId: 0,
    embedSubtitles: false,
    embedDanmaku: false,
    saveDanmaku: false,
  });

  const setInput = useCallback((value: string) => {
    inputRef.current = value;
    setInputState(value);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.bili
      .nav()
      .then((nav) => {
        if (!cancelled) setIsLogin(nav.isLogin);
      })
      .catch(() => {
        if (!cancelled) setIsLogin(false);
      });
    api.settings
      .get()
      .then((response) => {
        if (cancelled) return;
        defaultsRef.current = {
          qn: response.settings.defaultQn ?? null,
          codec: response.settings.preferCodec ?? null,
          audioQualityId: response.settings.defaultAudioQualityId ?? 0,
          embedSubtitles: response.settings.embedSubtitles ?? false,
          embedDanmaku: response.settings.embedDanmaku ?? false,
          saveDanmaku: response.settings.saveDanmaku ?? false,
        };
        setListFolder(response.settings.listFolder ?? true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const loadStreams = useCallback(
    async (
      target: VideoInfo,
      cid: number,
      options?: {
        qn?: number | null;
        codec?: Codec | null;
        audioOnly?: boolean;
        audioQualityId?: number | null;
        /** 只刷新实际音轨与预估大小，不覆盖清晰度/编码列表（切换音频质量时避免列表闪烁） */
        preserveVideoSelection?: boolean;
      },
    ) => {
      streamsSeq.current += 1;
      const seq = streamsSeq.current;
      const requestedAudioQualityId =
        options?.audioQualityId && options.audioQualityId > 0 ? options.audioQualityId : undefined;
      setStreamsLoading(true);
      try {
        // 取流逻辑按来源分派；其余前端逻辑只消费统一的 StreamsResponse。
        const response =
          target.source === "tiktok"
            ? await api.tiktok.streams(target.bvid)
            : target.source === "douyin"
            ? await api.douyin.streams({
                awemeId: target.bvid,
                qn: options?.qn ?? undefined,
                codec: options?.codec ?? undefined,
                audioOnly: options?.audioOnly ?? false,
              })
            : await api.bili.streams({
                bvid: target.bvid,
                cid,
                qn: options?.qn ?? undefined,
                codec: options?.codec ?? undefined,
                audioOnly: options?.audioOnly ?? false,
                audioQualityId: requestedAudioQualityId,
              });
        if (seq !== streamsSeq.current) return null;
        // 音频质量列表与「实际音轨」始终随取流结果更新（防御式兜底旧版接口未返回的情况）
        setAudioQualities(response.audioQualities ?? []);
        setSelectedStream(response.selected);
        // 所选音轨在当前视频不可用（如切换分P后没有无损/杜比）时回退「自动」，避免下拉框 value 无匹配项显示空白
        if (
          requestedAudioQualityId &&
          !(response.audioQualities ?? []).some((quality) => quality.id === requestedAudioQualityId)
        ) {
          setAudioQualityIdState(0);
        }
        if (options?.preserveVideoSelection) return response;
        const available = uniqueCodecs(response.qualities, response.selected.qn);
        const preferred = options?.codec ?? null;
        setQualities(response.qualities);
        setSelectedQn(response.selected.qn);
        setSelectedCodec(preferred && available.includes(preferred) ? preferred : response.selected.codec);
        return response;
      } catch (error) {
        if (seq !== streamsSeq.current) return null;
        setSelectedStream(null);
        if (!options?.preserveVideoSelection) {
          setQualities([]);
          setSelectedQn(null);
          setSelectedCodec(null);
        }
        toast.error("获取音视频信息失败：" + getErrorMessage(error), {
          description: "仍可关闭视频和独立音频，仅保存字幕或弹幕。",
        });
        return null;
      } finally {
        if (seq === streamsSeq.current) setStreamsLoading(false);
      }
    },
    [],
  );

  /** 主分P：优先已勾选的第一个分P，否则回退到视频第一个分P（合集模式始终如此）。 */
  const primaryPage = useMemo<VideoPage | null>(
    () => (video ? selectedPages[0] ?? firstPageOf(video) : null),
    [video, selectedPages],
  );

  /** 主分P cid 变化时才重新取流；相同 cid（如取消勾选后面的分P）不打断当前清晰度。 */
  const loadStreamsForPrimary = useCallback(
    (
      page: VideoPage | null,
      options?: { qn?: number | null; codec?: Codec | null; audioOnly?: boolean; audioQualityId?: number | null },
    ) => {
      if (!video || !page || !needsMedia) return;
      if (streamsCidRef.current === page.cid) return;
      streamsCidRef.current = page.cid;
      void loadStreams(video, page.cid, {
        qn: options?.qn ?? selectedQn,
        codec: options?.codec ?? selectedCodec,
        audioOnly: options?.audioOnly ?? audioOnly,
        audioQualityId: options?.audioQualityId ?? audioQualityId,
      });
    },
    [video, selectedQn, selectedCodec, audioOnly, audioQualityId, needsMedia, loadStreams],
  );

  const syncSubtitlesFor = useCallback(
    async (nextVideo: VideoInfo | null, nextPages: VideoPage[], nextEpisodes: CollectionEpisode[]) => {
      const targets = computeSubtitleTargets(nextVideo, nextPages, nextEpisodes);
      const targetKey = targets.map((target) => target.key).join("|");
      if (targets.length === 0) {
        subtitlesSeq.current += 1;
        loadedTargetKeyRef.current = "";
        setSubtitleTracks([]);
        setSubtitlesLoading(false);
        setSubtitlesError(null);
        setSelectedSubtitleLangs([]);
        return;
      }

      const applyTracks = (merged: SubtitleTrack[], errorMessage: string | null) => {
        const previousKey = loadedTargetKeyRef.current;
        const mode: SubtitleReconcileMode =
          previousKey === targetKey
            ? "preserve"
            : hasCustomSubtitleSelectionRef.current
              ? "target-change"
              : "initial";
        if (merged.length > 0 || errorMessage === null) {
          loadedTargetKeyRef.current = targetKey;
        }
        setSubtitleTracks(merged);
        setSubtitlesError(errorMessage);
        setSubtitlesLoading(false);
        if (merged.length > 0 || errorMessage === null) {
          setSelectedSubtitleLangs((current) => reconcileSubtitleSelection(merged, current, mode));
        }
      };

      const uncached = targets.filter((target) => !subtitleCacheRef.current.has(target.key));
      if (uncached.length === 0) {
        subtitlesSeq.current += 1;
        const merged = mergeSubtitleTracks(
          targets.map((target) => subtitleCacheRef.current.get(target.key) ?? []),
        );
        applyTracks(merged, null);
        return;
      }

      subtitlesSeq.current += 1;
      const seq = subtitlesSeq.current;
      setSubtitlesLoading(true);
      setSubtitlesError(null);

      let nextIndex = 0;
      let firstError: unknown = null;

      const runWorker = async () => {
        while (nextIndex < uncached.length) {
          if (seq !== subtitlesSeq.current) return;
          const current = uncached[nextIndex];
          nextIndex += 1;
          try {
            const response = await api.bili.subtitles({
              aid: current.aid,
              bvid: current.bvid,
              cid: current.cid,
            });
            if (seq !== subtitlesSeq.current) return;
            subtitleCacheRef.current.set(current.key, response.tracks ?? []);
          } catch (error) {
            if (seq !== subtitlesSeq.current) return;
            if (firstError === null) firstError = error;
          }
        }
      };

      const workerCount = Math.min(SUBTITLE_FETCH_CONCURRENCY, uncached.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      if (seq !== subtitlesSeq.current) return;

      const cachedLists = targets
        .map((target) => subtitleCacheRef.current.get(target.key))
        .filter((list): list is SubtitleTrack[] => Array.isArray(list));
      if (cachedLists.length === 0 && firstError !== null) {
        setSubtitleTracks([]);
        setSubtitlesError(getErrorMessage(firstError));
        setSubtitlesLoading(false);
        return;
      }
      const merged = mergeSubtitleTracks(cachedLists);
      const errorMessage = firstError !== null ? getErrorMessage(firstError) : null;
      applyTracks(merged, errorMessage);
    },
    [],
  );

  const parse = useCallback(
    async (value?: string): Promise<VideoResponse | null> => {
      const text = (value ?? inputRef.current).trim();
      if (!text) {
        toast.error("请先输入 BV 号、视频链接、抖音或 TikTok 分享链接");
        return null;
      }
      parseSeq.current += 1;
      streamsSeq.current += 1;
      subtitlesSeq.current += 1;
      setSubtitlesLoading(false);
      const seq = parseSeq.current;

      const tiktokUrl = extractTikTokUrl(text);
      const isTikTok = Boolean(tiktokUrl);
      const isDouyin = !isTikTok && (Boolean(extractDouyinUrl(text)) || /^\d{6,25}$/.test(text));

      setParsing(true);
      try {
        const response = isTikTok ? await api.tiktok.video(text) : isDouyin ? await api.douyin.video(text) : await api.bili.video(text);
        if (seq !== parseSeq.current) return null;
        const nextVideo = response.video;
        const collection = nextVideo.collection;
        const defaults = defaultsRef.current;
        const firstPage = firstPageOf(nextVideo);
        let nextPages: VideoPage[] = [];
        let nextEpisodes: CollectionEpisode[] = [];
        if (collection && countEpisodes(collection) > 1) {
          // 合集/番剧剧集模式：默认只勾选当前剧集；分P选择清空（取流回退到当前视频第一个分P）。
          const episodes = flattenEpisodes(collection.sections);
          const current =
            episodes.find((episode) => episode.id === collection.currentEpisodeId) ?? episodes[0] ?? null;
          nextEpisodes = current ? [current] : [];
        } else {
          nextPages = firstPage ? [firstPage] : [];
        }
        const primary = nextPages[0] ?? firstPage;
        setInput(text);
        setParsed(response.input);
        setVideo(nextVideo);
        setSelectedPages(nextPages);
        setSelectedEpisodes(nextEpisodes);
        setQualities([]);
        setAudioQualities([]);
        setSelectedStream(null);
        setSelectedQn(null);
        setSelectedCodec(null);
        setDownloadVideoState(true);
        setSaveAudioState(false);
        setSaveSubtitlesState(false);
        subtitleCacheRef.current.clear();
        loadedTargetKeyRef.current = null;
        hasCustomSubtitleSelectionRef.current = false;
        setSubtitleTracks([]);
        setSubtitlesLoading(false);
        setSubtitlesError(null);
        setSelectedSubtitleLangs([]);
        // 解析新视频时恢复设置页的默认音频质量（0 = 自动）
        setAudioQualityIdState(defaults.audioQualityId ?? 0);
        // 来源不支持的内嵌/资源选项直接关闭，避免创建出无法执行的任务
        const nextFeatures = nextVideo.features;
        setEmbedSubtitles(nextFeatures ? nextFeatures.subtitles && nextFeatures.video && defaults.embedSubtitles : defaults.embedSubtitles);
        setEmbedDanmaku(nextFeatures ? nextFeatures.danmaku && nextFeatures.video && defaults.embedDanmaku : defaults.embedDanmaku);
        setSaveDanmaku(nextFeatures ? nextFeatures.danmaku && defaults.saveDanmaku : defaults.saveDanmaku);
        setParsing(false);
        streamsCidRef.current = primary?.cid ?? null;
        if (primary) {
          void loadStreams(nextVideo, primary.cid, {
            qn: defaults.qn,
            codec: defaults.codec,
            audioOnly: false,
            audioQualityId: defaults.audioQualityId,
          });
        }
        return response;
      } catch (error) {
        if (seq !== parseSeq.current) return null;
        setParsing(false);
        toast.error("解析失败：" + getErrorMessage(error));
        return null;
      }
    },
    [loadStreams, setInput],
  );

  const togglePage = useCallback(
    (pageNumber: number) => {
      if (!video) return;
      const exists = selectedPages.some((page) => page.page === pageNumber);
      let next: VideoPage[];
      if (exists) {
        next = selectedPages.filter((page) => page.page !== pageNumber);
      } else {
        const target = video.pages.find((page) => page.page === pageNumber);
        if (!target) return;
        next = sortPages([...selectedPages, target]);
      }
      setSelectedPages(next);
      loadStreamsForPrimary(next[0] ?? firstPageOf(video));
      if (features.subtitles && saveSubtitles) {
        void syncSubtitlesFor(video, next, selectedEpisodes);
      }
    },
    [video, selectedPages, selectedEpisodes, features.subtitles, saveSubtitles, loadStreamsForPrimary, syncSubtitlesFor],
  );

  const toggleAllPages = useCallback(
    (checked: boolean) => {
      if (!video) return;
      const next = checked ? sortPages(video.pages) : [];
      setSelectedPages(next);
      loadStreamsForPrimary(next[0] ?? firstPageOf(video));
      if (features.subtitles && saveSubtitles) {
        void syncSubtitlesFor(video, next, selectedEpisodes);
      }
    },
    [video, selectedEpisodes, features.subtitles, saveSubtitles, loadStreamsForPrimary, syncSubtitlesFor],
  );

  const toggleEpisode = useCallback(
    (episodeId: number) => {
      const collection = video?.collection ?? null;
      if (!collection) return;
      const episodes = flattenEpisodes(collection.sections);
      const exists = selectedEpisodes.some((episode) => episode.id === episodeId);
      let next: CollectionEpisode[];
      if (exists) {
        next = selectedEpisodes.filter((episode) => episode.id !== episodeId);
      } else {
        const target = episodes.find((episode) => episode.id === episodeId);
        if (!target) return;
        const order = new Map<number, number>();
        episodes.forEach((episode, index) => order.set(episode.id, index));
        next = [...selectedEpisodes, target].sort(
          (left, right) =>
            (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.id) ?? Number.MAX_SAFE_INTEGER),
        );
      }
      setSelectedEpisodes(next);
      if (features.subtitles && saveSubtitles) {
        void syncSubtitlesFor(video, selectedPages, next);
      }
    },
    [video, selectedPages, selectedEpisodes, features.subtitles, saveSubtitles, syncSubtitlesFor],
  );

  const toggleAllEpisodes = useCallback(
    (checked: boolean) => {
      const collection = video?.collection ?? null;
      if (!collection) {
        setSelectedEpisodes([]);
        if (video && features.subtitles && saveSubtitles) {
          void syncSubtitlesFor(video, selectedPages, []);
        }
        return;
      }
      const next = checked ? flattenEpisodes(collection.sections) : [];
      setSelectedEpisodes(next);
      if (features.subtitles && saveSubtitles) {
        void syncSubtitlesFor(video, selectedPages, next);
      }
    },
    [video, selectedPages, features.subtitles, saveSubtitles, syncSubtitlesFor],
  );

  const selectQn = useCallback(
    (qn: number) => {
      const available = uniqueCodecs(qualities, qn);
      const nextCodec = selectedCodec && available.includes(selectedCodec) ? selectedCodec : available[0] ?? null;
      setSelectedQn(qn);
      setSelectedCodec(nextCodec);
      if (!video || !primaryPage) return;
      streamsCidRef.current = primaryPage.cid;
      void loadStreams(video, primaryPage.cid, {
        qn,
        codec: nextCodec,
        audioOnly,
        audioQualityId,
      });
    },
    [qualities, selectedCodec, video, primaryPage, audioOnly, audioQualityId, loadStreams],
  );

  const selectCodec = useCallback(
    (codec: Codec) => {
      setSelectedCodec(codec);
      if ((video?.source !== "douyin" && video?.source !== "tiktok") || !primaryPage || selectedQn === null) return;
      void loadStreams(video, primaryPage.cid, {
        qn: selectedQn,
        codec,
        audioOnly,
        audioQualityId,
        preserveVideoSelection: true,
      });
    },
    [video, primaryPage, selectedQn, audioOnly, audioQualityId, loadStreams],
  );

  /** 选择音频质量：立即按当前清晰度/编码重新取流，让「实际音轨/预估大小」同步更新。 */
  const selectAudioQuality = useCallback(
    (id: number) => {
      const nextId = id > 0 ? id : 0;
      setAudioQualityIdState(nextId);
      if (!video || !primaryPage) return;
      void loadStreams(video, primaryPage.cid, {
        qn: selectedQn,
        codec: selectedCodec,
        audioOnly,
        audioQualityId: nextId,
        preserveVideoSelection: true,
      });
    },
    [video, primaryPage, selectedQn, selectedCodec, audioOnly, loadStreams],
  );

  /** 资源选择不依赖取流成功；只保存字幕/弹幕时忽略仍在进行的取流请求。 */
  const updateMediaSelection = useCallback(
    (nextDownloadVideo: boolean, nextSaveAudio: boolean) => {
      setDownloadVideoState(nextDownloadVideo);
      setSaveAudioState(nextSaveAudio);
      if (!nextDownloadVideo && !nextSaveAudio) {
        streamsSeq.current += 1;
        streamsCidRef.current = null;
        setStreamsLoading(false);
        setSelectedStream(null);
        return;
      }
      if (!video || !primaryPage) return;
      streamsCidRef.current = primaryPage.cid;
      void loadStreams(video, primaryPage.cid, {
        qn: selectedQn,
        codec: selectedCodec,
        audioOnly: !nextDownloadVideo && nextSaveAudio,
        audioQualityId,
      });
    },
    [video, primaryPage, selectedQn, selectedCodec, audioQualityId, loadStreams],
  );

  const setDownloadVideo = useCallback(
    (value: boolean) => updateMediaSelection(value, saveAudio),
    [updateMediaSelection, saveAudio],
  );

  const setSaveAudio = useCallback(
    (value: boolean) => updateMediaSelection(downloadVideo, features.audio ? value : false),
    [updateMediaSelection, downloadVideo, features.audio],
  );

  const setSaveSubtitles = useCallback(
    (value: boolean) => {
      const next = features.subtitles ? value : false;
      setSaveSubtitlesState(next);
      if (!next) {
        subtitlesSeq.current += 1;
        setSubtitlesLoading(false);
      } else if (video) {
        void syncSubtitlesFor(video, selectedPages, selectedEpisodes);
      }
    },
    [features.subtitles, video, selectedPages, selectedEpisodes, syncSubtitlesFor],
  );

  const toggleSubtitle = useCallback(
    (lang: string) => {
      hasCustomSubtitleSelectionRef.current = true;
      setSelectedSubtitleLangs((current) => toggleSubtitleLang(current, lang, subtitleTracks));
    },
    [subtitleTracks],
  );

  const toggleAllSubtitles = useCallback(
    (checked: boolean) => {
      hasCustomSubtitleSelectionRef.current = true;
      setSelectedSubtitleLangs(toggleAllSubtitleLangs(checked, subtitleTracks));
    },
    [subtitleTracks],
  );

  const retrySubtitles = useCallback(() => {
    if (!video || !features.subtitles || !saveSubtitles) return;
    for (const target of computeSubtitleTargets(video, selectedPages, selectedEpisodes)) {
      subtitleCacheRef.current.delete(target.key);
    }
    void syncSubtitlesFor(video, selectedPages, selectedEpisodes);
  }, [video, features.subtitles, saveSubtitles, selectedPages, selectedEpisodes, syncSubtitlesFor]);

  const createDownloads = useCallback(async (): Promise<DownloadTask[]> => {
    if (!video || (selectedPages.length === 0 && selectedEpisodes.length === 0)) {
      toast.error("请先勾选要下载的分P或合集剧集");
      return [];
    }
    const selection = {
      downloadVideo: downloadVideo && features.video,
      saveAudio: saveAudio && features.audio,
      saveSubtitles: saveSubtitles && features.subtitles,
      saveDanmaku: saveDanmaku && features.danmaku,
    };
    if (!hasDownloadSelection(selection)) {
      toast.error("请至少选择一种要保存的资源");
      return [];
    }
    if (needsMedia && (streamsLoading || !selectedStream || (downloadVideo && (selectedQn === null || selectedCodec === null)))) {
      toast.error("音视频信息尚未就绪，请稍候重试，或只选择字幕与弹幕");
      return [];
    }
    if (selection.saveSubtitles) {
      if (subtitlesLoading) {
        toast.error("字幕列表尚未加载完成，请稍候重试");
        return [];
      }
      if (subtitlesError !== null && subtitleTracks.length === 0) {
        toast.error("获取可用字幕失败，请先重试或关闭 SRT 字幕");
        return [];
      }
      if (subtitleTracks.length > 0 && selectedSubtitleLangs.length === 0) {
        toast.error("请至少选择一条要下载的字幕");
        return [];
      }
    }
    const subtitleLangs =
      selection.saveSubtitles && subtitleTracks.length > 0 ? selectedSubtitleLangs : undefined;
    const taskQn = selectedQn ?? defaultsRef.current.qn ?? 80;
    const taskCodec = selectedCodec ?? defaultsRef.current.codec ?? "avc";
    const collection = video.collection;
    const hasMultiplePages = video.pages.length > 1;
    /** 合集剧集 id -> 展平后的 1-based 序号 */
    const episodeIndexes = new Map<number, number>();
    if (collection) {
      let index = 0;
      for (const section of collection.sections) {
        for (const episode of section.episodes) {
          index += 1;
          episodeIndexes.set(episode.id, index);
        }
      }
    }

    interface PlannedTask {
      label: string;
      input: CreateTaskInput;
    }

    // 分P 与合集合并：按 bvid + cid + page 去重，分P优先。
    const planned = new Map<string, PlannedTask>();
    for (const page of selectedPages) {
      const key = selectionKey(video.bvid, page.cid, page.page);
      if (planned.has(key)) continue;
      planned.set(key, {
        label: "第 " + String(page.page) + " P",
        input: {
          source: video.source,
          bvid: video.bvid,
          aid: video.aid,
          cid: page.cid,
          page: page.page,
          title: video.title,
          partTitle: page.title,
          cover: video.cover,
          upName: video.owner.name,
          qn: taskQn,
          qualityName: selectedStream?.label,
          codec: taskCodec,
          audioOnly,
          ...selection,
          subtitleLangs,
          audioQualityId: audioQualityId > 0 ? audioQualityId : null,
          embedSubtitles: selection.downloadVideo && embedSubtitles,
          listTitle: hasMultiplePages ? video.title : null,
          listIndex: page.page,
          embedDanmaku: selection.downloadVideo && embedDanmaku,
          sourceUrl:
            video.source === "douyin"
              ? (video.redirectUrl ?? "https://www.douyin.com/video/" + video.bvid)
              : video.source === "tiktok"
                ? (video.redirectUrl ?? "https://www.tiktok.com/video/" + video.bvid)
                : "https://www.bilibili.com/video/" + video.bvid + (page.page > 1 ? "?p=" + String(page.page) : ""),
        },
      });
    }
    for (const episode of selectedEpisodes) {
      const key = selectionKey(episode.bvid, episode.cid, episode.page);
      if (planned.has(key)) continue;
      planned.set(key, {
        label: episode.title || "合集剧集",
        input: {
          source: video.source,
          bvid: episode.bvid,
          aid: episode.aid,
          cid: episode.cid,
          page: episode.page,
          title: episode.title,
          partTitle: episode.title,
          cover: episode.cover || video.cover,
          upName: video.owner.name,
          qn: taskQn,
          qualityName: selectedStream?.label,
          codec: taskCodec,
          audioOnly,
          ...selection,
          subtitleLangs,
          audioQualityId: audioQualityId > 0 ? audioQualityId : null,
          embedSubtitles: selection.downloadVideo && embedSubtitles,
          listTitle: collection?.title ?? null,
          listIndex: episodeIndexes.get(episode.id) ?? null,
          embedDanmaku: selection.downloadVideo && embedDanmaku,
          sourceUrl: episode.sourceUrl ?? "https://www.bilibili.com/video/" + episode.bvid,
        },
      });
    }

    const targets = Array.from(planned.values());
    setCreating(true);
    const created: DownloadTask[] = [];
    let failed = 0;
    try {
      for (const target of targets) {
        try {
          const response = await api.tasks.create(target.input);
          created.push(response.task);
        } catch (error) {
          failed += 1;
          toast.error("「" + target.label + "」创建失败：" + getErrorMessage(error));
        }
      }
    } finally {
      setCreating(false);
    }
    if (created.length > 0) {
      if (failed === 0) {
        toast.success("已加入 " + String(created.length) + " 个下载任务", { description: video.title });
      } else {
        toast.warning("已加入 " + String(created.length) + " 个下载任务，" + String(failed) + " 个失败");
      }
    }
    return created;
  }, [
    video,
    features,
    selectedPages,
    selectedEpisodes,
    selectedQn,
    selectedCodec,
    selectedStream,
    streamsLoading,
    downloadVideo,
    saveAudio,
    saveSubtitles,
    subtitleTracks,
    subtitlesLoading,
    subtitlesError,
    selectedSubtitleLangs,
    needsMedia,
    audioOnly,
    audioQualityId,
    embedSubtitles,
    embedDanmaku,
    saveDanmaku,
  ]);

  const qualityChoices = useMemo(() => {
    const map = new Map<number, QualityOption>();
    for (const quality of qualities) {
      if (!map.has(quality.qn)) map.set(quality.qn, quality);
    }
    return Array.from(map.values()).sort((left, right) => right.qn - left.qn);
  }, [qualities]);

  const codecChoices = useMemo(() => {
    if (selectedQn === null) return [];
    const available = uniqueCodecs(qualities, selectedQn);
    if (available.length > 0) return available;
    return selectedCodec ? [selectedCodec] : [];
  }, [qualities, selectedQn, selectedCodec]);

  const collection = video?.collection ?? null;
  /** 实际选中的音频质量（无音轨时为 null） */
  const selectedAudioQuality = selectedStream?.audioQuality ?? null;
  const totalSelected = selectedPages.length + selectedEpisodes.length;
  const selectedItemCount = useMemo(
    () => (video ? collectSelectedItems(video.bvid, selectedPages, selectedEpisodes).length : 0),
    [video, selectedPages, selectedEpisodes],
  );
  const subtitleReady =
    !features.subtitles ||
    !saveSubtitles ||
    (!subtitlesLoading &&
      !(subtitlesError !== null && subtitleTracks.length === 0) &&
      !(subtitleTracks.length > 0 && selectedSubtitleLangs.length === 0) &&
      !(subtitleTracks.length === 0 && !downloadVideo && !saveAudio && !saveDanmaku && selectedItemCount <= 1));
  const canDownload =
    video !== null &&
    totalSelected > 0 &&
    hasDownloadSelection({ downloadVideo, saveAudio, saveSubtitles, saveDanmaku }) &&
    subtitleReady &&
    (!needsMedia || (!streamsLoading && selectedStream !== null && (!downloadVideo || (selectedQn !== null && selectedCodec !== null)))) &&
    !parsing &&
    !creating;

  return {
    input,
    setInput,
    video,
    features,
    parsed,
    isLogin,
    qualityChoices,
    codecChoices,
    selectedPages,
    selectedEpisodes,
    collection,
    totalSelected,
    selectedPage: primaryPage,
    selectedQn,
    selectedCodec,
    selectedStream,
    audioQualityId,
    audioQualities,
    selectedAudioQuality,
    audioOnly,
    downloadVideo,
    saveAudio,
    saveSubtitles,
    embedSubtitles,
    embedDanmaku,
    saveDanmaku,
    listFolder,
    subtitleTracks,
    subtitlesLoading,
    subtitlesError,
    selectedSubtitleLangs,
    parsing,
    streamsLoading,
    creating,
    canDownload,
    parse,
    togglePage,
    toggleAllPages,
    toggleEpisode,
    toggleAllEpisodes,
    selectQn,
    selectCodec,
    selectAudioQuality,
    setDownloadVideo,
    setSaveAudio,
    setSaveSubtitles,
    toggleSubtitle,
    toggleAllSubtitles,
    retrySubtitles,
    setEmbedSubtitles,
    setEmbedDanmaku,
    setSaveDanmaku,
    createDownloads,
  };
}
