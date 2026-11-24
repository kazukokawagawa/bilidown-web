"use client";

import { useState } from "react";
import { Check, Copy, Download, Images, UserRound } from "lucide-react";
import { toast } from "sonner";
import { FadeInImage } from "@/components/shared/motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { stripHtml } from "@/lib/format";
import type { VideoInfo } from "@/lib/types";

export function DouyinImagePostPanel({ video }: { video: VideoInfo }) {
  const [copied, setCopied] = useState(false);
  const [imageMode, setImageMode] = useState<"mp4" | "live">("mp4");
  const desc = stripHtml(video.desc).trim();
  const liveCount = video.images?.filter((image) => image.liveVideoUrl).length ?? 0;
  const images = video.images ?? [];

  async function copyDescription() {
    try {
      await navigator.clipboard.writeText(desc);
      setCopied(true);
      toast.success("简介文案已复制");
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error("复制失败，请检查浏览器剪贴板权限");
    }
  }

  function downloadMedia(url: string, filename: string) {
    const params = new URLSearchParams({ url, filename });
    const link = document.createElement("a");
    link.href = "/api/douyin/media?" + params.toString();
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  function imageExtension(url: string): string {
    try {
      return new URL(url).pathname.match(/\.(jpe?g|png|webp|heic)$/i)?.[1] ?? "jpg";
    } catch {
      return "jpg";
    }
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader className="gap-3 border-b bg-muted/20 px-4 py-4 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge variant="secondary" className="gap-1.5 font-medium">
            <Images className="h-3.5 w-3.5" aria-hidden="true" />
            抖音图文 · {images.length} 张图片
          </Badge>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" className="h-8" onClick={copyDescription} disabled={!desc}>
              {copied ? <Check className="mr-1.5 h-4 w-4" aria-hidden="true" /> : <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />}
              {copied ? "已复制" : "复制简介"}
            </Button>
            {video.redirectUrl ? (
              <a href={video.redirectUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-muted-foreground underline-offset-4 hover:underline">
                打开抖音原作品
              </a>
            ) : null}
          </div>
        </div>
        <CardTitle className="text-lg leading-snug sm:text-xl">{stripHtml(video.title)}</CardTitle>
        <CardDescription className="flex items-center gap-1.5">
          <UserRound className="h-3.5 w-3.5" aria-hidden="true" />
          {video.owner.name}
          <span aria-hidden="true">·</span>
          图集可逐张保存
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4 px-4 pb-5 pt-4 sm:px-5">
        <section aria-label="图集图片" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">作品图片</h2>
            {liveCount > 0 ? (
              <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-background px-3 py-2 text-xs">
                <legend className="sr-only">动图保存格式</legend>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input type="radio" name="douyin-image-mode" checked={imageMode === "mp4"} onChange={() => setImageMode("mp4")} />
                  动态片段 MP4
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input type="radio" name="douyin-image-mode" checked={imageMode === "live"} onChange={() => setImageMode("live")} />
                  实况素材（图片 + MP4）
                </label>
              </fieldset>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-3">
            {images.map((image, index) => (
              <article key={image.url + String(index)} className="min-w-0 overflow-hidden rounded-xl border bg-background shadow-sm">
                <a href={image.url} target="_blank" rel="noopener noreferrer" title="在新标签页打开原图" className="block overflow-hidden bg-muted">
                  <FadeInImage
                    src={image.url}
                    alt={"图集图片 " + String(index + 1)}
                    referrerPolicy="no-referrer"
                    loading={index < 6 ? "eager" : "lazy"}
                    className="aspect-[4/5] w-full object-cover transition-transform duration-300 hover:scale-[1.03]"
                  />
                </a>
                <div className="flex items-center justify-between gap-2 p-2.5">
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    {String(index + 1).padStart(2, "0")} / {String(images.length)}
                    {image.liveVideoUrl ? " · 实况" : ""}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 shrink-0 px-2.5 text-xs"
                    onClick={() => {
                      const base = "douyin-" + video.bvid + "-" + String(index + 1);
                      const imageUrl = image.downloadUrl ?? image.url;
                      if (imageMode === "live" && image.liveVideoUrl) {
                        downloadMedia(imageUrl, base + "." + imageExtension(imageUrl));
                        window.setTimeout(() => downloadMedia(image.liveVideoUrl!, base + ".mp4"), 180);
                      } else if (imageMode === "mp4" && image.liveVideoUrl) {
                        downloadMedia(image.liveVideoUrl, base + ".mp4");
                      } else {
                        downloadMedia(imageUrl, base + "." + imageExtension(imageUrl));
                      }
                    }}
                  >
                    <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    下载
                  </Button>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="rounded-xl border bg-muted/20 p-3.5 sm:p-4" aria-label="图文简介">
          <h2 className="mb-2 text-sm font-semibold">作品简介</h2>
          <p className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground">
            {desc || "这个图文作品没有填写简介。"}
          </p>
        </section>
      </CardContent>
    </Card>
  );
}
