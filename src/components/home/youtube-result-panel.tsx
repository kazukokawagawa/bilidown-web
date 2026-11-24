"use client";

import { useEffect, useState } from "react";
import { Download, ExternalLink, Loader2, PlayCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface YoutubeMetadata {
  id: string;
  url: string;
  title: string;
  author: string;
  thumbnail: string;
  embedUrl: string;
}

export function YoutubeResultPanel({ videoId }: { videoId: string }) {
  const [metadata, setMetadata] = useState<YoutubeMetadata | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><PlayCircle className="h-5 w-5 text-red-600" />YouTube 视频</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {metadata ? (
          <>
            <div className="grid gap-4 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
              <div className="aspect-video overflow-hidden rounded-lg bg-muted">
                <iframe className="h-full w-full" src={metadata.embedUrl} title={metadata.title} allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerPolicy="strict-origin-when-cross-origin" allowFullScreen />
              </div>
              <div className="space-y-3">
                <div>
                  <h2 className="text-lg font-semibold leading-snug">{metadata.title}</h2>
                  {metadata.author ? <p className="mt-1 text-sm text-muted-foreground">{metadata.author}</p> : null}
                </div>
                <p className="text-sm text-muted-foreground">下载由本机/部署服务器上的 yt-dlp 提供；仅下载你拥有或已获授权、且未受 DRM 保护的内容。</p>
                <div className="flex flex-wrap gap-2">
                  <Button asChild>
                    <a href={`/api/youtube/download?id=${encodeURIComponent(videoId)}`}><Download className="mr-2 h-4 w-4" />下载 MP4</a>
                  </Button>
                  <Button asChild variant="outline">
                    <a href={metadata.url} target="_blank" rel="noreferrer"><ExternalLink className="mr-2 h-4 w-4" />在 YouTube 打开</a>
                  </Button>
                </div>
              </div>
            </div>
          </>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取视频信息…</div>
        )}
      </CardContent>
    </Card>
  );
}
