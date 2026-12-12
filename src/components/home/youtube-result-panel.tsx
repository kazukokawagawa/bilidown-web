"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, ExternalLink, Loader2, PlayCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { YoutubeAudioOption, YoutubeQualityOption } from "@/server/youtube/yt-dlp";

interface YoutubeMetadata {
  id: string;
  url: string;
  title: string;
  author: string;
  thumbnail: string;
  embedUrl: string;
}

interface YoutubeFormatsResponse {
  videoId: string;
  title: string;
  author: string;
  thumbnail: string;
  qualities: YoutubeQualityOption[];
  audio: YoutubeAudioOption | null;
  ffmpegAvailable: boolean;
  mergeEnabled: boolean;
}

export function YoutubeResultPanel({ videoId }: { videoId: string }) {
  const router = useRouter();
  const [metadata, setMetadata] = useState<YoutubeMetadata | null>(null);
  const [ytDlpMetadata, setYtDlpMetadata] = useState<YoutubeMetadata | null>(null);
  const displayMetadata = ytDlpMetadata ?? metadata;
  const queueTitle = displayMetadata?.title?.trim() || metadata?.title?.trim() || `YouTube 视频 ${videoId}`;
  const [error, setError] = useState<string | null>(null);
  const [qualities, setQualities] = useState<YoutubeQualityOption[]>([]);
  const [selectedFormatId, setSelectedFormatId] = useState("");
  const [audioOption, setAudioOption] = useState<YoutubeAudioOption | null>(null);
  const [downloadMode, setDownloadMode] = useState<"video" | "audio">("video");
  const [youtubeContainer, setYoutubeContainer] = useState<"mp4" | "mkv">("mp4");
  const [saveSubtitles, setSaveSubtitles] = useState(false);
  const [formatsVideoId, setFormatsVideoId] = useState<string | null>(null);
  const [qualityErrorState, setQualityErrorState] = useState<{ videoId: string; message: string } | null>(null);
  const qualityError = qualityErrorState?.videoId === videoId ? qualityErrorState.message : null;
  const qualityLoading = formatsVideoId !== videoId && !qualityError;
  const [ffmpegAvailable, setFfmpegAvailable] = useState(false);
  const [mergeEnabled, setMergeEnabled] = useState(false);
  const [queueing, setQueueing] = useState(false);
  const selectedQuality = useMemo(
    () => qualities.find((quality) => quality.formatId === selectedFormatId) ?? null,
    [qualities, selectedFormatId],
  );
  const selectedFormat = downloadMode === "video" ? selectedQuality : audioOption;
  const needsFfmpeg = downloadMode === "video" && (Boolean(selectedQuality?.requiresFfmpeg) || youtubeContainer === "mkv");
  const mergeUnavailable = needsFfmpeg && (!ffmpegAvailable || !mergeEnabled);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/youtube/video?id=${encodeURIComponent(videoId)}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body?.error || "获取 YouTube 视频信息失败");
        return body as YoutubeMetadata;
      })
      .then(setMetadata)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "获取 YouTube 视频信息失败");
      });
    return () => controller.abort();
  }, [videoId]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/youtube/formats?id=${encodeURIComponent(videoId)}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body?.error || "获取 YouTube 清晰度失败");
        return body as YoutubeFormatsResponse;
      })
      .then((data) => {
        setYtDlpMetadata({
          id: data.videoId,
          url: `https://www.youtube.com/watch?v=${data.videoId}`,
          title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : `YouTube 视频 ${videoId}`,
          author: typeof data.author === "string" ? data.author : "",
          thumbnail: typeof data.thumbnail === "string" && data.thumbnail.trim()
            ? data.thumbnail
            : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          embedUrl: `https://www.youtube-nocookie.com/embed/${data.videoId}`,
        });
        setFormatsVideoId(data.videoId);
        setQualityErrorState(null);
        setQualities(data.qualities);
        setSelectedFormatId(data.qualities[0]?.formatId ?? "");
        setAudioOption(data.audio);
        if (data.qualities.length === 0 && data.audio) setDownloadMode("audio");
        setFfmpegAvailable(data.ffmpegAvailable);
        setMergeEnabled(data.mergeEnabled);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setQualityErrorState({ videoId, message: reason instanceof Error ? reason.message : "获取 YouTube 清晰度失败" });
      });
    return () => controller.abort();
  }, [videoId]);

  async function addToQueue() {
    if (!displayMetadata || !selectedFormat || queueing || mergeUnavailable) return;
    setQueueing(true);
    try {
      const response = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "youtube",
          bvid: videoId,
          aid: 0,
          cid: 0,
          page: 1,
          title: queueTitle,
          partTitle: queueTitle,
          cover: displayMetadata.thumbnail,
          upName: displayMetadata.author,
          qn: downloadMode === "video" ? (selectedQuality?.height ?? 0) : 0,
          qualityName: selectedFormat.label,
          ytDlpFormatId: selectedFormat.formatId,
          youtubeContainer: downloadMode === "video" ? youtubeContainer : "mp4",
          codec: "avc",
          audioOnly: downloadMode === "audio",
          downloadVideo: downloadMode === "video",
          saveAudio: downloadMode === "audio",
          saveSubtitles,
          saveDanmaku: false,
          sourceUrl: displayMetadata.url,
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || "加入下载队列失败");
      toast.success(`已加入下载队列：${selectedFormat.label}`);
      router.push("/downloads");
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "加入下载队列失败");
      setQueueing(false);
    }
  }

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><PlayCircle className="h-5 w-5 text-red-600" />YouTube 视频</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {displayMetadata ? (
          <div className="grid gap-4 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <div className="aspect-video overflow-hidden rounded-lg bg-muted">
              <iframe className="h-full w-full" src={displayMetadata.embedUrl} title={displayMetadata.title} allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerPolicy="strict-origin-when-cross-origin" allowFullScreen />
            </div>
            <div className="space-y-3">
              <div>
                <h2 className="text-lg font-semibold leading-snug">{displayMetadata.title}</h2>
                {displayMetadata.author ? <p className="mt-1 text-sm text-muted-foreground">{displayMetadata.author}</p> : null}
              </div>
              <p className="text-sm text-muted-foreground">可下载视频或仅音频；可选 MP4 / MKV 容器，并按需保存字幕文件。</p>
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor={`youtube-mode-${videoId}`}>下载内容</Label>
                  <Select value={downloadMode} onValueChange={(value) => setDownloadMode(value as "video" | "audio")}>
                    <SelectTrigger id={`youtube-mode-${videoId}`} className="w-full" aria-label="选择 YouTube 下载内容">
                      <SelectValue placeholder="选择下载内容" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="video">视频 + 原音轨</SelectItem>
                      <SelectItem value="audio">仅音频（M4A）</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {downloadMode === "video" ? (
                  <>
                    <div className="space-y-2">
                      <Label htmlFor={`youtube-quality-${videoId}`}>下载清晰度</Label>
                      {qualityLoading ? (
                        <div className="flex h-10 items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取可用清晰度…</div>
                      ) : qualityError ? (
                        <p role="alert" className="text-sm text-destructive">{qualityError}</p>
                      ) : qualities.length > 0 ? (
                        <Select value={selectedFormatId} onValueChange={setSelectedFormatId}>
                          <SelectTrigger id={`youtube-quality-${videoId}`} className="w-full" aria-label="选择 YouTube 下载清晰度">
                            <SelectValue placeholder="选择清晰度" />
                          </SelectTrigger>
                          <SelectContent>
                            {qualities.map((quality) => (
                              <SelectItem key={quality.formatId} value={quality.formatId}>{quality.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <p className="text-sm text-muted-foreground">此视频没有可用的视频清晰度，可切换到仅音频。</p>
                      )}
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor={`youtube-container-${videoId}`}>合并容器</Label>
                      <Select value={youtubeContainer} onValueChange={(value) => setYoutubeContainer(value as "mp4" | "mkv")}>
                        <SelectTrigger id={`youtube-container-${videoId}`} className="w-full" aria-label="选择 YouTube 视频容器">
                          <SelectValue placeholder="选择容器" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="mp4">MP4</SelectItem>
                          <SelectItem value="mkv">MKV</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </>
                ) : audioOption ? (
                  <p className="rounded-md bg-muted px-3 py-2 text-sm">音频格式：{audioOption.label}</p>
                ) : (
                  <p role="status" className="text-sm text-amber-700 dark:text-amber-400">该视频没有可直接保存的 M4A 音轨。</p>
                )}
                <div className="flex items-start gap-2">
                  <Checkbox id={`youtube-subtitles-${videoId}`} checked={saveSubtitles} onCheckedChange={(checked) => setSaveSubtitles(checked === true)} />
                  <div className="space-y-1">
                    <Label htmlFor={`youtube-subtitles-${videoId}`} className="cursor-pointer">下载字幕文件</Label>
                    <p className="text-xs text-muted-foreground">保存可用的人工字幕和自动字幕；字幕按语言单独保存为 SRT / VTT 文件。</p>
                  </div>
                </div>
                {mergeUnavailable ? (
                  <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
                    {!ffmpegAvailable ? "当前未检测到 FFmpeg；分离音视频或 MKV 输出需要合并，请先在设置中配置 FFmpeg。" : "设置中已关闭 FFmpeg 合并；所选清晰度或 MKV 输出需要开启合并。"}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void addToQueue()} disabled={!selectedFormat || qualityLoading || Boolean(qualityError) || queueing || mergeUnavailable}>
                  {queueing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
                  {queueing ? "加入中…" : "加入下载队列"}
                </Button>
                <Button asChild variant="outline">
                  <a href={displayMetadata.url} target="_blank" rel="noreferrer"><ExternalLink className="mr-2 h-4 w-4" />在 YouTube 打开</a>
                </Button>
              </div>
            </div>
          </div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取视频信息…</div>
        )}
      </CardContent>
    </Card>
  );
}
