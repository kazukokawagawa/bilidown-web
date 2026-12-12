"use client";

import Link from "next/link";
import { Loader2, SlidersHorizontal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { revealDelay } from "@/components/shared/motion";
import { AUTO_AUDIO_QUALITY_LABEL, CODEC_NAMES, QUALITY_LABELS } from "@/lib/constants";
import { hasDownloadSelection } from "@/lib/download-selection";
import { cn } from "@/lib/utils";
import type {
  AudioQualityOption,
  Codec,
  DownloadSelection,
  QualityOption,
  SubtitleTrack,
  VideoFeatures,
} from "@/lib/types";

interface QualitySelectorProps extends DownloadSelection {
  qualities: QualityOption[];
  codecChoices: Codec[];
  audioQualities: AudioQualityOption[];
  selectedQn: number | null;
  selectedCodec: Codec | null;
  selectedAudioQualityId: number;
  selectedAudioQuality: AudioQualityOption | null;
  embedSubtitles: boolean;
  embedDanmaku: boolean;
  ffmpegAvailable: boolean;
  isLogin: boolean;
  /** 当前来源支持保存的内容 */
  features: VideoFeatures;
  loading: boolean;
  disabled?: boolean;
  selectedPartCount?: number;
  subtitleTracks: SubtitleTrack[];
  selectedSubtitleLangs: string[];
  subtitlesLoading: boolean;
  subtitlesError: string | null;
  onQnChange: (qn: number) => void;
  onCodecChange: (codec: Codec) => void;
  onAudioQualityChange: (id: number) => void;
  onDownloadVideoChange: (value: boolean) => void;
  onSaveAudioChange: (value: boolean) => void;
  onSaveSubtitlesChange: (value: boolean) => void;
  onToggleSubtitle: (lang: string) => void;
  onToggleAllSubtitles: (checked: boolean) => void;
  onRetrySubtitles: () => void;
  onSaveDanmakuChange: (value: boolean) => void;
  onEmbedSubtitlesChange: (value: boolean) => void;
  onEmbedDanmakuChange: (value: boolean) => void;
}

function ResourceToggle({ id, label, description, checked, disabled, index, onChange }: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  index: number;
  onChange: (value: boolean) => void;
}) {
  return (
    <div
      className="anim-fade-up flex items-start justify-between gap-4 rounded-lg border bg-muted/30 p-3 transition-shadow duration-200 hover:shadow-sm"
      style={revealDelay(index)}
    >
      <div className="space-y-0.5">
        <Label htmlFor={id} className="text-sm font-medium">{label}</Label>
        <p id={id + "-description"} className="text-xs text-muted-foreground">{description}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} aria-describedby={id + "-description"} />
    </div>
  );
}

export function QualitySelector({
  qualities,
  codecChoices,
  audioQualities,
  selectedQn,
  selectedCodec,
  selectedAudioQualityId,
  selectedAudioQuality,
  downloadVideo,
  saveAudio,
  saveSubtitles,
  saveDanmaku,
  embedSubtitles,
  embedDanmaku,
  ffmpegAvailable,
  isLogin,
  features,
  loading,
  disabled,
  selectedPartCount = 0,
  subtitleTracks,
  selectedSubtitleLangs,
  subtitlesLoading,
  subtitlesError,
  onQnChange,
  onCodecChange,
  onAudioQualityChange,
  onDownloadVideoChange,
  onSaveAudioChange,
  onSaveSubtitlesChange,
  onToggleSubtitle,
  onToggleAllSubtitles,
  onRetrySubtitles,
  onSaveDanmakuChange,
  onEmbedSubtitlesChange,
  onEmbedDanmakuChange,
}: QualitySelectorProps) {
  const needsMedia = downloadVideo || saveAudio;
  const showSkeleton = loading && qualities.length === 0;
  const selectDisabled = disabled || loading;
  const audioQualityDisabled = selectDisabled || audioQualities.length === 0;
  const showAudioQuality = features.audio && features.audioQuality !== false;
  const requiresFfmpegForAudio = features.audioRequiresFfmpeg === true;
  const hasSelection = hasDownloadSelection({ downloadVideo, saveAudio, saveSubtitles, saveDanmaku });
  const selectedSubtitleSet = new Set(selectedSubtitleLangs);
  const selectedSubtitleCount = subtitleTracks.filter((track) => selectedSubtitleSet.has(track.lang)).length;
  const allSubtitlesSelected = subtitleTracks.length > 0 && selectedSubtitleCount === subtitleTracks.length;
  const singleSubtitleOnlyEmpty =
    !subtitlesLoading &&
    subtitlesError === null &&
    subtitleTracks.length === 0 &&
    !downloadVideo &&
    !saveAudio &&
    !saveDanmaku &&
    selectedPartCount <= 1;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <SlidersHorizontal className="h-4 w-4" />
          下载选项
        </CardTitle>
        <CardDescription>自由组合保存内容；关闭视频后，也可单独下载音频、字幕或弹幕。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <ResourceToggle
            id="download-video"
            label="视频（含原音轨）"
            description="保存视频画面与原音轨，可继续选择清晰度和编码。"
            checked={downloadVideo}
            onChange={onDownloadVideoChange}
            disabled={disabled}
            index={0}
          />
          {features.audio ? (
          <ResourceToggle
            id="save-audio"
            label={requiresFfmpegForAudio ? "纯音频（M4A）" : "独立音频"}
            description={requiresFfmpegForAudio
              ? ffmpegAvailable
                ? "选择体积最小的可用抖音流，提取原音轨为 M4A；先下载视频到临时目录。"
                : "提取音轨为 M4A 需要配置服务端 FFmpeg。"
              : ffmpegAvailable
                ? "单独保存 M4A / FLAC 音频文件，可与视频同时下载。"
                : "单独保存 M4A 音频；Hi-Res 无损音轨以原始 M4S 分片保存。"}
            checked={saveAudio}
            onChange={onSaveAudioChange}
            disabled={disabled || (requiresFfmpegForAudio && !ffmpegAvailable)}
            index={1}
          />
          ) : null}
          {features.subtitles ? (
          <>
          <ResourceToggle
            id="save-subtitles"
            label="SRT 字幕"
            description="单独保存可用语言的 B 站 CC 字幕；无需下载视频，也无需 ffmpeg。"
            checked={saveSubtitles}
            onChange={onSaveSubtitlesChange}
            disabled={disabled}
            index={2}
          />
          {saveSubtitles ? (
            <div className="anim-fade-up space-y-2.5 rounded-lg border bg-muted/20 p-3">
              {subtitlesLoading ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                  <span>正在获取可用字幕列表…</span>
                </div>
              ) : null}

              {!subtitlesLoading && subtitlesError !== null ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p
                    role="status"
                    className={cn(
                      "min-w-0 flex-1 text-xs",
                      subtitleTracks.length === 0
                        ? "text-destructive"
                        : "text-amber-600 dark:text-amber-400",
                    )}
                  >
                    {subtitlesError}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={disabled || subtitlesLoading}
                    onClick={onRetrySubtitles}
                  >
                    重试
                  </Button>
                </div>
              ) : null}

              {!subtitlesLoading && subtitlesError === null && subtitleTracks.length === 0 ? (
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">
                    当前所选内容未检测到可用 CC 字幕（部分字幕需登录后获取）
                  </p>
                  {singleSubtitleOnlyEmpty ? (
                    <p role="status" className="text-xs text-amber-600 dark:text-amber-400">
                      当前视频没有可单独下载的字幕
                    </p>
                  ) : null}
                </div>
              ) : null}

              {!subtitlesLoading && subtitleTracks.length > 0 ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">选择要下载的字幕语言</span>
                    <div className="flex shrink-0 items-center gap-2 rounded-lg border bg-muted/40 px-2.5 py-1 transition-colors duration-200 hover:border-primary/30 hover:bg-muted/70">
                      <Checkbox
                        id="select-all-subtitles"
                        checked={allSubtitlesSelected}
                        onCheckedChange={(checked) => onToggleAllSubtitles(checked === true)}
                        disabled={disabled}
                      />
                      <label
                        htmlFor="select-all-subtitles"
                        title="全选 / 取消全选"
                        className="cursor-pointer select-none whitespace-nowrap text-xs font-medium"
                      >
                        全选
                        <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                          已选 {selectedSubtitleCount}/{subtitleTracks.length}
                        </span>
                      </label>
                    </div>
                  </div>

                  <div className="scroll-area max-h-48 space-y-1.5 overflow-y-auto pr-1">
                    {subtitleTracks.map((track) => {
                      const checked = selectedSubtitleSet.has(track.lang);
                      const displayLabel = track.label.trim() || track.lang;
                      return (
                        <div
                          key={track.lang}
                          role="button"
                          tabIndex={disabled ? -1 : 0}
                          onClick={() => {
                            if (!disabled) onToggleSubtitle(track.lang);
                          }}
                          onKeyDown={(event) => {
                            if (disabled) return;
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onToggleSubtitle(track.lang);
                            }
                          }}
                          className={cn(
                            "flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-[background-color,border-color] duration-150 hover:bg-muted/50",
                            checked ? "border-primary/60 bg-primary/5" : "bg-background/50",
                            disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                          )}
                        >
                          <span onClick={(event) => event.stopPropagation()}>
                            <Checkbox
                              checked={checked}
                              disabled={disabled}
                              onCheckedChange={() => onToggleSubtitle(track.lang)}
                              aria-label={"选择字幕 " + displayLabel}
                            />
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium" title={displayLabel}>
                            {displayLabel}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                            {track.lang}
                          </span>
                          {track.ai ? (
                            <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">
                              AI
                            </Badge>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>

                  {selectedSubtitleCount === 0 ? (
                    <p role="status" className="text-xs text-amber-600 dark:text-amber-400">
                      请至少选择一条要下载的字幕。
                    </p>
                  ) : null}

                  {selectedPartCount > 1 ? (
                    <p className="text-xs text-muted-foreground">
                      多P/合集任务将按所选语言匹配各分P/剧集的可用字幕。
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
          </>
          ) : null}
          {features.danmaku ? (
          <ResourceToggle
            id="save-danmaku"
            label="XML / ASS 弹幕"
            description="将两种格式的弹幕保存到「弹幕」子文件夹；无需下载视频。"
            checked={saveDanmaku}
            onChange={onSaveDanmakuChange}
            disabled={disabled}
            index={3}
          />
          ) : null}
        </div>

        {!hasSelection ? (
          <p role="status" className="text-xs text-amber-600 dark:text-amber-400">请至少选择一种要保存的资源。</p>
        ) : null}

        {needsMedia ? showSkeleton ? (
          <div className="space-y-2">
            {downloadVideo ? <><Skeleton className="h-9 w-full" /><Skeleton className="h-9 w-full" /></> : null}
            <Skeleton className="h-9 w-full" />
          </div>
        ) : (
          <>
            {downloadVideo ? (
              <>
                <div className="space-y-2">
                  <Label htmlFor="quality-select">清晰度</Label>
                  <Select
                    value={selectedQn !== null ? String(selectedQn) : ""}
                    onValueChange={(value) => onQnChange(Number(value))}
                    disabled={selectDisabled || qualities.length === 0}
                  >
                    <SelectTrigger id="quality-select" className="w-full">
                      <SelectValue placeholder={qualities.length === 0 ? "暂无可用清晰度" : "选择清晰度"} />
                    </SelectTrigger>
                    <SelectContent>
                      {qualities.map((quality) => {
                        const locked = quality.needsLogin && !isLogin;
                        const label = quality.label || QUALITY_LABELS[quality.qn] || String(quality.qn);
                        return (
                          <SelectItem key={quality.qn} value={String(quality.qn)} disabled={locked}>
                            {label}{locked ? "（登录后可下载）" : ""}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="codec-select">编码</Label>
                  <Select
                    value={selectedCodec ?? ""}
                    onValueChange={(value) => {
                      if (value === "avc" || value === "hevc" || value === "av1") onCodecChange(value);
                    }}
                    disabled={selectDisabled || codecChoices.length === 0}
                  >
                    <SelectTrigger id="codec-select" className="w-full">
                      <SelectValue placeholder={codecChoices.length === 0 ? "暂无可用编码" : "选择编码"} />
                    </SelectTrigger>
                    <SelectContent>
                      {codecChoices.map((codec) => <SelectItem key={codec} value={codec}>{CODEC_NAMES[codec]}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </>
            ) : null}
            {showAudioQuality ? (
            <div className="space-y-2">
              <Label htmlFor="audio-quality-select">音频质量</Label>
              <Select
                value={String(selectedAudioQualityId)}
                onValueChange={(value) => onAudioQualityChange(Number(value))}
                disabled={audioQualityDisabled}
              >
                <SelectTrigger id="audio-quality-select" className="w-full">
                  <SelectValue placeholder={audioQualities.length === 0 ? "暂无可用音频质量" : "选择音频质量"} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">{AUTO_AUDIO_QUALITY_LABEL}</SelectItem>
                  {audioQualities.map((quality) => {
                    const locked = quality.needsLogin && !isLogin;
                    return (
                      <SelectItem key={quality.id} value={String(quality.id)} disabled={locked}>
                        {quality.label}{locked ? "（需登录/大会员）" : ""}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {selectedAudioQuality ? "实际音轨：" + selectedAudioQuality.label : "自动选择账号可用的最佳音轨"}
              </p>
            </div>
            ) : null}
          </>
        ) : null}

        {downloadVideo && (features.subtitles || features.danmaku) ? (
          <div className="space-y-2 border-t pt-4">
            <p className="text-xs font-medium text-muted-foreground">视频内嵌选项</p>
            {features.subtitles ? (
            <ResourceToggle
              id="embed-subtitles"
              label="内嵌字幕（MKV）"
              description="将可用的 CC 字幕封装进视频，需要 ffmpeg；可同时单独保存 SRT。"
              checked={embedSubtitles && ffmpegAvailable}
              onChange={onEmbedSubtitlesChange}
              disabled={disabled || !ffmpegAvailable}
              index={4}
            />
            ) : null}
            {features.danmaku ? (
            <ResourceToggle
              id="embed-danmaku"
              label="内嵌弹幕（MKV 软字幕）"
              description="将 ASS 弹幕封装进视频，需要 ffmpeg；可同时单独保存 XML / ASS。"
              checked={embedDanmaku && ffmpegAvailable}
              onChange={onEmbedDanmakuChange}
              disabled={disabled || !ffmpegAvailable}
              index={5}
            />
            ) : null}
          </div>
        ) : null}
        {downloadVideo && !ffmpegAvailable && (features.subtitles || features.danmaku) ? (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            未检测到 ffmpeg：内嵌字幕与内嵌弹幕不可用，音视频将分别保存；下载完成后可在下载页用「浏览器合并」合成 MP4。
          </p>
        ) : null}
        {!downloadVideo && saveAudio ? (
          <p className="text-xs text-muted-foreground">
            {requiresFfmpegForAudio
              ? "将从所选抖音视频中提取原音轨并保存为 M4A；当前清晰度的视频数据会先下载到临时目录。"
              : <>独立音频以「音频质量」为准。自动模式优先选择账号可用的 Hi-Res 无损 / 杜比全景声。{ffmpegAvailable
                ? "无损音轨保存为 FLAC，其余保存为 M4A。"
                : "未检测到 ffmpeg：无损音轨保留为 M4S 分片，转为 FLAC 需要 ffmpeg；其余音轨保存为 M4A。"}</>}
          </p>
        ) : null}
        {!needsMedia && hasSelection ? (
          <p className="text-xs text-muted-foreground">仅保存选中的字幕与弹幕，无需获取视频流。可用文件将在下载完成后列出。</p>
        ) : null}
        {selectedPartCount > 1 ? (
          <p className="text-xs text-muted-foreground">已选 {selectedPartCount} 个条目（分P/合集），批量任务统一使用当前资源选项{downloadVideo ? "、清晰度与编码" : ""}。</p>
        ) : null}
        {!isLogin && needsMedia && features.subtitles ? (
          <p className="anim-fade-in rounded-md bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            <Link href="/account" className="font-medium text-primary underline-offset-4 hover:underline">登录 B 站账号</Link>
            后可下载 1080P 及以上清晰度和 132K/192K 音频；Hi-Res 无损与杜比全景声需要大会员。
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
