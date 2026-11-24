"use client";

import type { LucideIcon } from "lucide-react";
import {
  ChartColumn,
  Check,
  Copy,
  Download,
  CircleCheck,
  Clock3,
  Coins,
  FileText,
  Info,
  Lightbulb,
  MessageSquare,
  MessagesSquare,
  Play,
  Share2,
  Star,
  Tags,
  TextAlignStart,
  ThumbsUp,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FadeInImage, revealDelay } from "@/components/shared/motion";
import { formatCount, formatDuration, formatUnixDate, stripHtml } from "@/lib/format";
import type { VideoInfo, VideoPage } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { useState } from "react";

const COPYRIGHT_LABELS: Record<number, string> = {
  1: "自制",
  2: "转载",
};

interface StatItem {
  label: string;
  value: string;
  icon: LucideIcon;
}

interface DetailRow {
  label: string;
  value: string;
  /** 技术字段（BV/av 号）用等宽字体展示 */
  mono?: boolean;
}

function StatTile({ label, value, icon: Icon, index }: StatItem & { index: number }) {
  return (
    <div
      className="anim-fade-up flex min-w-0 items-center gap-2 rounded-lg border bg-muted/30 px-2.5 py-2 transition-colors duration-200 hover:border-primary/30 hover:bg-muted/50"
      style={revealDelay(index, 30, 10)}
    >
      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0">
        <p className="text-[11px] leading-tight text-muted-foreground">{label}</p>
        <p className="truncate text-sm font-semibold tabular-nums" title={value}>
          {value}
        </p>
      </div>
    </div>
  );
}

interface VideoDetailCardProps {
  /** lg 下拉满父级剩余高度：单P/无列表时填满左栏底部空白（内容内部滚动） */
  fill?: boolean;
  video: VideoInfo;
  /** 当前用于取流的主分P（单P视频通常为 P1） */
  page: VideoPage | null;
  /** 是否已登录，用于展示与清晰度相关的提示 */
  isLogin?: boolean;
}

/**
 * 单P / 无分P列表时展示的详情卡。
 * 视频卡只展示 3 行简介摘要与 4 项数据，这里补充完整简介、全部数据与视频参数，
 * 并像分P列表一样在 lg 下拉满左栏剩余高度，避免左侧留出大片空白。
 */
export function VideoDetailCard({ fill, video, page, isLogin = false }: VideoDetailCardProps) {
  const desc = stripHtml(video.desc).trim();
  const [copied, setCopied] = useState(false);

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
  const pageLabel = page ? "P" + String(page.page) + (page.title ? " · " + page.title : "") : "当前分P";

  const platformStats: StatItem[] = (video.source === "douyin" || video.source === "tiktok")
    ? [
        { label: "点赞", value: formatCount(video.stat.like), icon: ThumbsUp },
        { label: "评论", value: formatCount(video.stat.reply), icon: MessageSquare },
        { label: "收藏", value: formatCount(video.stat.favorite), icon: Star },
        { label: "分享", value: formatCount(video.stat.share), icon: Share2 },
      ]
    : [
        { label: "播放", value: formatCount(video.stat.view), icon: Play },
        { label: "点赞", value: formatCount(video.stat.like), icon: ThumbsUp },
        { label: "投币", value: formatCount(video.stat.coin), icon: Coins },
        { label: "收藏", value: formatCount(video.stat.favorite), icon: Star },
        { label: "评论", value: formatCount(video.stat.reply), icon: MessageSquare },
        { label: "分享", value: formatCount(video.stat.share), icon: Share2 },
        { label: "弹幕", value: formatCount(video.stat.danmaku), icon: MessagesSquare },
      ];
  const stats: StatItem[] = [
    ...platformStats,
    { label: "时长", value: formatDuration(video.duration), icon: Clock3 },
  ];

  // 分区名在匿名请求下可能为空（B 站 view 接口现状），为空时不展示该行
  const tname = video.tname?.trim();
  const collectionTitle = video.collection?.title?.trim();
  const idLabel = video.idLabel ?? "BV 号";
  const features = video.features;
  const isImagePost = !features?.video && Boolean(video.images?.length);
  const rows: DetailRow[] = [
    { label: "视频类型", value: isImagePost ? "图集作品" : video.pages.length > 1 ? "多P视频" : "单P视频" },
  ];
  if (video.copyright !== undefined) rows.push({ label: "版权", value: COPYRIGHT_LABELS[video.copyright] ?? "未知" });
  if (tname) rows.push({ label: "分区", value: tname });
  rows.push({ label: idLabel, value: video.bvid, mono: true });
  if (video.aid > 0) rows.push({ label: "av 号", value: "av" + String(video.aid), mono: true });
  if (video.pages.length > 1 || video.videos > 1) {
    rows.push({ label: "分P 数", value: String(video.pages.length > 0 ? video.pages.length : video.videos) + " P" });
  }
  if (page) rows.push({ label: "当前分P", value: pageLabel });
  if (collectionTitle) rows.push({ label: "所属合集", value: collectionTitle });
  rows.push({ label: "发布时间", value: formatUnixDate(video.pubdate) });

  const tips = [
    video.pages.length <= 1
      ? "该视频只有一个分P，已自动选中 " + pageLabel + "，无需再勾选分P。"
      : "已按当前分P取流，可在左侧切换要下载的分P。",
    isImagePost
      ? "该作品是图集，暂不支持批量下载，可在上方预览原图。"
      : (video.source === "douyin" || video.source === "tiktok")
        ? "抖音作品为无水印单文件 MP4，创建任务后可在「下载」页查看进度。"
        : isLogin
          ? "清晰度与编码已按当前账号权限获取，可在右侧自由切换。"
          : "未登录时高清清晰度不可用，登录后可下载 1080P 及以上清晰度。",
    features?.video === false
      ? "当前作品没有可下载的视频流。"
      : "任务创建后可在「下载」页查看进度。",
  ];
  if (features?.subtitles) tips.push("内嵌字幕 / 弹幕需要本机 ffmpeg。");

  return (
    <Card className={cn("flex min-h-0 flex-col", fill && "lg:flex-1")}>
      <CardHeader className="shrink-0">
        <CardTitle className="flex items-center gap-2 text-base">
          <FileText className="h-4 w-4" />
          视频详情
        </CardTitle>
        <CardDescription>完整简介、视频数据与参数；解析结果会自动带入右侧下载选项。</CardDescription>
      </CardHeader>
      <CardContent className={cn("flex flex-col", fill && "lg:min-h-0 lg:flex-1")}>
        <div
          className={cn(
            "scroll-area min-h-0 space-y-5 overflow-y-auto pr-1",
            fill && "lg:flex-1 lg:[contain:size]",
          )}
          // 可滚动区域需要可聚焦，键盘用户才能用方向键/PageDown 翻看详情内容
          tabIndex={0}
          role="region"
          aria-label="视频详情内容"
        >
          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-sm font-medium">
              <TextAlignStart className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              视频简介
            </h3>
            <div className="space-y-2">
              <p className="rounded-lg border bg-muted/30 p-3 text-sm leading-relaxed whitespace-pre-line break-words text-muted-foreground select-text">
                {desc || "这个视频没有写简介哦！"}
              </p>
              {(video.source === "douyin" || video.source === "tiktok") ? (
                <Button type="button" size="sm" variant="outline" onClick={copyDescription} disabled={!desc}>
                  {copied ? <Check className="mr-1.5 h-4 w-4" /> : <Copy className="mr-1.5 h-4 w-4" />}
                  {copied ? "已复制" : "复制简介文案"}
                </Button>
              ) : null}
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-sm font-medium">
              <ChartColumn className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              数据总览
            </h3>
            {/* 2 列铺满卡片宽度：单P详情卡通常很高（与右栏下载选项等高），4 列会显得稀疏且底部留白更多 */}
            <div className="grid grid-cols-2 gap-2">
              {stats.map((stat, index) => (
                <StatTile key={stat.label} label={stat.label} value={stat.value} icon={stat.icon} index={index} />
              ))}
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-sm font-medium">
              <Info className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              视频信息
            </h3>
            <dl className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
              {rows.map((row, index) => (
                <div
                  key={row.label}
                  className="anim-fade-up flex min-w-0 items-center justify-between gap-3 border-b border-dashed pb-1.5 text-sm last:border-b-0"
                  style={revealDelay(index, 25, 10)}
                >
                  <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
                  <dd
                    className={cn("min-w-0 truncate text-right font-medium", row.mono && "font-mono text-xs")}
                    title={row.value}
                  >
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
          </section>

          {video.tags && video.tags.length > 0 ? (
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 text-sm font-medium">
                <Tags className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                视频标签
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {video.tags.map((tag, index) => (
                  <Badge
                    key={tag}
                    variant="secondary"
                    className="anim-fade-up max-w-full font-normal"
                    style={revealDelay(index, 25, 10)}
                    title={tag}
                  >
                    <span className="truncate">{tag}</span>
                  </Badge>
                ))}
              </div>
            </section>
          ) : null}

          {video.images && video.images.length > 0 ? (
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 text-sm font-medium">
                <FileText className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                图集（{video.images.length} 张）
              </h3>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {video.images.map((image, index) => (
                  <div key={image.url + String(index)} className="min-w-0 overflow-hidden rounded-lg border bg-muted/20">
                    <a href={image.url} target="_blank" rel="noopener noreferrer" title="打开原图">
                      <FadeInImage
                        src={image.url}
                        alt={"图集图片 " + String(index + 1)}
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        className="aspect-square w-full object-cover transition-transform duration-300 hover:scale-105"
                      />
                    </a>
                    <div className="flex items-center justify-between gap-1 p-2">
                      <span className="text-xs text-muted-foreground">第 {index + 1} 张{image.liveVideoUrl ? " · 实况" : ""}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 px-2 text-xs"
                        onClick={() => {
                          const base = "douyin-" + video.bvid + "-" + String(index + 1);
                          if (image.liveVideoUrl) {
                            downloadMedia(image.liveVideoUrl, base + ".mp4");
                          } else {
                            // url 是页面预览图；downloadUrl 才是作品提供的原图地址。
                            const imageUrl = image.downloadUrl || image.url;
                            const ext = new URL(imageUrl).pathname.match(/\.(jpe?g|png|webp|heic)$/i)?.[1] ?? "jpg";
                            downloadMedia(imageUrl, base + "." + ext);
                          }
                        }}
                      >
                        <Download className="mr-1 h-3.5 w-3.5" />
                        {image.liveVideoUrl ? "下载实况 MP4" : "下载图片"}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-sm font-medium">
              <Lightbulb className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              下载提示
            </h3>
            <ul className="space-y-1.5">
              {tips.map((tip) => (
                <li key={tip} className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
                  <CircleCheck
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <span>{tip}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </CardContent>
    </Card>
  );
}
