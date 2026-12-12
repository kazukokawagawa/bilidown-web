"use client";

import { useState } from "react";
import {
  Copy,
  ExternalLink,
  FileAudio,
  FileDown,
  FileText,
  Film,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { FadeInImage } from "@/components/shared/motion";
import { StatusBadge } from "@/components/shared/status-badge";
import { useIsDesktop } from "@/hooks/use-desktop";
import { api, getErrorMessage } from "@/lib/api-client";
import { getDesktopBridge } from "@/lib/desktop";
import { getTaskDownloadFiles, isSplitVideoTask } from "@/lib/download";
import { getDownloadSelection } from "@/lib/download-selection";
import { CODEC_NAMES } from "@/lib/constants";
import { formatBytes, formatEta, formatSpeed } from "@/lib/format";
import type { DownloadTask, TaskAction } from "@/lib/types";
import { cn } from "@/lib/utils";
import { BrowserMergeButton } from "./browser-merge-button";

interface TaskRowProps {
  task: DownloadTask;
  busy: boolean;
  /** /api/system/info：浏览器端 ffmpeg.wasm 资源是否就绪 */
  browserFfmpegAvailable: boolean;
  /** 浏览器端 ffmpeg 引擎 wasm 字节数（首次使用提示） */
  browserFfmpegBytes: number | null;
  onAction: (id: string, action: TaskAction) => void;
}

function taskPercent(task: DownloadTask): number {
  if (task.status === "completed") return 100;
  if (task.totalBytes > 0) {
    return Math.max(0, Math.min(100, (task.downloadedBytes / task.totalBytes) * 100));
  }
  return Math.max(0, Math.min(100, task.progress));
}

function etaSeconds(task: DownloadTask): number | null {
  if (task.status !== "downloading" || task.totalBytes <= 0 || task.speed <= 0) return null;
  const remaining = task.totalBytes - task.downloadedBytes;
  if (remaining <= 0) return null;
  return remaining / task.speed;
}

function statusDetail(task: DownloadTask): string {
  switch (task.status) {
    case "queued":
      return "排队等待中…";
    case "downloading": {
      // 服务端速度已做 5s 窗口 + EMA 平滑，这里只负责展示；
      // 速度为 0 时（刚开始/网络抖动）不拼接无意义的「0 B/s · 剩余 --」。
      if (task.speed <= 0) {
        return task.downloadedBytes > 0 ? "正在下载…" : "正在连接…";
      }
      const eta = etaSeconds(task);
      if (eta === null) {
        return formatSpeed(task.speed);
      }
      return formatSpeed(task.speed) + " · 剩余 " + formatEta(eta);
    }
    case "merging": {
      const { downloadVideo } = getDownloadSelection(task);
      if (!downloadVideo) return "正在保存资源文件…";
      const subtitles = task.embedSubtitles;
      const danmaku = task.embedDanmaku;
      if (subtitles && danmaku) return "正在合并音视频、字幕与弹幕…";
      if (subtitles) return "正在合并音视频与字幕…";
      if (danmaku) return "正在合并音视频与弹幕…";
      return "正在合并音视频…";
    }
    case "completed":
      // 字幕/弹幕数量已由下方标签展示，这里只保留状态描述，避免重复一长串文案。
      return "已完成";
    case "paused":
      return "已暂停，可继续下载";
    case "error":
      return "下载失败";
    case "cancelled":
      return "已取消";
  }
}

/** 任务标签：结构信息用描边，功能信息用浅底，长文案截断避免撑破一行 */
interface TaskBadge {
  key: string;
  label: string;
  title?: string;
  variant: "outline" | "secondary";
  className?: string;
}

function taskBadges(task: DownloadTask): TaskBadge[] {
  const badges: TaskBadge[] = [];
  const selection = getDownloadSelection(task);
  // 分P名与视频标题一致时只显示「P3」，避免同一串名字在卡片里出现两次
  const partLabel =
    task.partTitle && task.partTitle !== task.title
      ? "P" + String(task.page) + " " + task.partTitle
      : task.page > 1
        ? "P" + String(task.page)
        : null;
  if (partLabel) {
    badges.push({ key: "part", label: partLabel, variant: "outline", className: "max-w-56 truncate" });
  }
  if (task.listTitle) {
    badges.push({
      key: "list",
      label: "列表 · " + task.listTitle,
      variant: "outline",
      className: "max-w-48 truncate",
    });
  }
  // 非音频任务：视频音轨为杜比全景声 / Hi-Res 无损时单独提示；普通 AAC 音轨不额外占位。
  if (
    selection.downloadVideo &&
    task.audioQualityId >= 30250 &&
    task.audioQualityName &&
    task.audioQualityName !== "自动"
  ) {
    badges.push({
      key: "audio-quality",
      label: "音轨 · " + task.audioQualityName,
      variant: "secondary",
      className: "max-w-40 truncate",
    });
  }
  if (task.embedSubtitles && selection.downloadVideo) {
    badges.push({
      key: "subtitle",
      label:
        task.status !== "completed"
          ? "内嵌字幕"
          : task.format === "mkv" && task.subtitleCount > 0
            ? "内嵌字幕 ×" + task.subtitleCount
            : "字幕未内嵌",
      variant: "secondary",
    });
  }
  if (task.embedDanmaku && selection.downloadVideo) {
    badges.push({
      key: "danmaku",
      label:
        task.status !== "completed"
          ? "内嵌弹幕"
          : task.format === "mkv" && task.danmakuCount > 0
            // danmakuCount 记录获取数量，不能据此保证 ASS 轨道已成功内嵌。
            ? "弹幕已获取 ×" + task.danmakuCount
            : "弹幕未内嵌",
      variant: "secondary",
    });
  }
  if (selection.saveAudio) {
    badges.push({ key: "audio-file", label: selection.downloadVideo ? "独立音频" : "仅音频", variant: "secondary" });
  }
  if (selection.saveSubtitles) {
    const langs = task.subtitleLangs;
    if (langs && langs.length > 0) {
      const label =
        langs.length === 1
          ? "字幕 · " + langs[0]
          : langs.length === 2
            ? "字幕 · " + langs[0] + ", " + langs[1]
            : "字幕 ×" + String(langs.length);
      badges.push({
        key: "subtitle-file",
        label,
        title: langs.length >= 3 ? langs.join("、") : undefined,
        variant: "secondary",
        className: "max-w-52 truncate",
      });
    } else {
      badges.push({ key: "subtitle-file", label: "字幕文件", variant: "secondary" });
    }
  }
  if (selection.saveDanmaku) {
    badges.push({ key: "danmaku-file", label: "弹幕 XML / ASS", variant: "secondary" });
  }
  return badges;
}

export function TaskRow({ task, busy, browserFfmpegAvailable, browserFfmpegBytes, onAction }: TaskRowProps) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const isDesktop = useIsDesktop();
  const percent = taskPercent(task);
  const canPause = task.status === "queued" || task.status === "downloading";
  const canResume = task.status === "paused";
  const canCancel =
    task.status === "queued" ||
    task.status === "downloading" ||
    task.status === "merging" ||
    task.status === "paused";
  const canRetry = task.status === "error" || task.status === "cancelled";
  const canOpenFile = task.status === "completed";
  const selection = getDownloadSelection(task);
  const downloadFiles = canOpenFile && !isDesktop ? getTaskDownloadFiles(task) : [];
  const hasRevealTarget = Boolean(task.filePath || (task.savedFiles && task.savedFiles.length > 0));
  const totalSize = task.totalBytes > 0 ? task.totalBytes : task.fileSize ?? 0;
  // 服务端未合并（format=m4s）时才能单独取回音视频分片 / 在浏览器内合并
  const isSplitTask = isSplitVideoTask(task);
  const qualityMeta = selection.downloadVideo
    ? task.qualityName
    : selection.saveAudio && task.audioQualityName !== "自动" ? task.audioQualityName : null;
  const metaParts = [
    task.upName,
    task.bvid,
    qualityMeta,
    selection.downloadVideo ? CODEC_NAMES[task.codec] : null,
  ].filter((part): part is string => Boolean(part));
  const badges = taskBadges(task);
  const idLabel = task.source === "douyin" ? "作品 ID" : task.source === "tiktok" || task.source === "youtube" || task.source === "twitter" ? "视频 ID" : "BV 号";
  const sourceUrl =
    task.sourceUrl ||
    (task.source === "douyin"
      ? "https://www.douyin.com/video/" + task.bvid
      : task.source === "tiktok"
        ? "https://www.tiktok.com/video/" + task.bvid
        : task.source === "youtube"
          ? "https://www.youtube.com/watch?v=" + task.bvid
          : task.source === "twitter"
            ? "https://x.com/i/status/" + task.bvid
            : "https://www.bilibili.com/video/" + task.bvid);

  async function handleReveal() {
    try {
      const data = await api.tasks.reveal(task.id);
      const desktop = getDesktopBridge();
      if (desktop) {
        const result = await desktop.showItemInFolder(data.path);
        if (result && !result.ok) {
          toast.error(result.error || "无法定位文件");
          return;
        }
        toast.success("已在资源管理器中定位文件");
      } else {
        await navigator.clipboard.writeText(data.path);
        toast.success("文件路径已复制到剪贴板");
      }
    } catch (cause) {
      toast.error(getErrorMessage(cause));
    }
  }

  async function handleCopyBv() {
    try {
      await navigator.clipboard.writeText(task.bvid);
      toast.success(idLabel + "已复制到剪贴板");
    } catch {
      toast.error("复制失败，请手动复制");
    }
  }

  return (
    <Card className="hover-lift overflow-hidden py-0">
      <div className="flex flex-col gap-3 p-4">
        {/* 信息区：封面 + 标题 / 元信息 / 标签。操作按钮单独放到底部工具栏，
            避免按钮把正文挤成一条窄缝（窄窗口下标题被截断、标签逐行换行）。 */}
        <div className="flex items-start gap-3">
          <div className="relative hidden h-[72px] w-24 shrink-0 overflow-hidden rounded-md border bg-muted sm:block">
            {task.cover ? (
              // B 站图片需要 no-referrer，否则会被防盗链拦截；加载完成后由 FadeInImage 淡入
              <FadeInImage
                src={task.cover}
                alt={task.title}
                referrerPolicy="no-referrer"
                loading="lazy"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full items-center justify-center text-muted-foreground">
                <Film className="h-6 w-6" />
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <StatusBadge status={task.status} />
              <a
                href={sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 flex-1 truncate text-sm font-medium hover:underline"
                title={task.title}
              >
                {task.title}
              </a>
            </div>
            <p className="truncate text-xs text-muted-foreground" title={metaParts.join(" · ")}>
              {metaParts.join(" · ")}
            </p>
            {badges.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {badges.map((badge) => (
                  <Badge
                    key={badge.key}
                    variant={badge.variant}
                    title={badge.title}
                    className={cn("h-5 px-2 text-[11px] font-normal", badge.className)}
                  >
                    {badge.label}
                  </Badge>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <Progress
          value={percent}
          className="h-1.5"
          animated={task.status === "downloading" || task.status === "merging"}
          indeterminate={(task.status === "downloading" || task.status === "merging") && task.totalBytes <= 0 && (task.source === "youtube" || task.progress <= 0)}
          indicatorClassName={task.status === "completed" ? "bg-emerald-500" : undefined}
        />

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">{statusDetail(task)}</span>
          <span className="shrink-0 tabular-nums">
            {task.totalBytes > 0 ? (
              <>
                {formatBytes(task.downloadedBytes)} / {formatBytes(totalSize)}
                {" · "}
                {percent.toFixed(1)}%
              </>
            ) : (
              // 总大小未知时只展示已下载字节（无数据时退回文件大小），避免出现「0 B / 0 B」。
              <>{formatBytes(task.downloadedBytes > 0 ? task.downloadedBytes : totalSize)}</>
            )}
          </span>
        </div>

        {task.status === "error" && task.error ? (
          <p className="anim-shake rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{task.error}</p>
        ) : null}
        {task.status === "completed" && task.error ? (
          // 已完成任务也可能带告警（如字幕内嵌失败），用琥珀色与失败状态区分。
          <p className="rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-400">
            {task.error}
          </p>
        ) : null}
        {downloadFiles.length > 0 ? (
          <ul className="divide-y rounded-md border px-3" aria-label="已保存文件">
            {downloadFiles.map((file) => (
              <li key={file.key} className="flex min-w-0 items-center gap-2 py-2">
                {file.kind === "video" ? (
                  <Film className="h-4 w-4 shrink-0 text-muted-foreground" />
                ) : file.kind === "audio" ? (
                  <FileAudio className="h-4 w-4 shrink-0 text-muted-foreground" />
                ) : (
                  <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs" title={file.fileName}>{file.fileName}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {file.label}{file.fileSize !== null ? " · " + formatBytes(file.fileSize) : ""}
                  </p>
                </div>
                <Button asChild size="sm" variant="outline" className="shrink-0">
                  <a href={file.url} aria-label={"下载" + file.label + "：" + file.fileName}>
                    <FileDown className="h-4 w-4" />
                    下载
                  </a>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {task.status === "completed" && task.danmakuPath && !(task.savedFiles ?? []).some((file) => file.kind === "danmaku") ? (
          <p className="truncate text-xs text-muted-foreground" title={task.danmakuPath}>
            弹幕：{task.danmakuPath}
          </p>
        ) : null}

        {/* 底部操作栏：始终右对齐、可换行，窄屏也不会侵入正文区 */}
        <div className="flex flex-wrap items-center justify-end gap-1.5 border-t pt-3">
          {canPause ? (
            <Button
              size="icon-sm"
              variant="outline"
              title="暂停"
              aria-label="暂停"
              disabled={busy}
              onClick={() => onAction(task.id, "pause")}
            >
              <Pause className="h-4 w-4" />
            </Button>
          ) : null}
          {canResume ? (
            <Button
              size="icon-sm"
              variant="outline"
              title="继续"
              aria-label="继续"
              disabled={busy}
              onClick={() => onAction(task.id, "resume")}
            >
              <Play className="h-4 w-4" />
            </Button>
          ) : null}
          {canCancel ? (
            <Button
              size="icon-sm"
              variant="outline"
              title="取消"
              aria-label="取消"
              disabled={busy}
              onClick={() => onAction(task.id, "cancel")}
            >
              <X className="h-4 w-4" />
            </Button>
          ) : null}
          {canRetry ? (
            <Button
              size="icon-sm"
              variant="outline"
              title="重试"
              aria-label="重试"
              disabled={busy}
              onClick={() => onAction(task.id, "retry")}
            >
              <RotateCcw className="h-4 w-4" />
            </Button>
          ) : null}
          {canOpenFile ? (
            <>
              {isSplitTask ? (
                <BrowserMergeButton task={task} available={browserFfmpegAvailable} coreBytes={browserFfmpegBytes} />
              ) : null}
              <Button
                size="icon-sm"
                variant="outline"
                title={"复制" + idLabel}
                aria-label={"复制" + idLabel}
                onClick={() => void handleCopyBv()}
              >
                <Copy className="h-4 w-4" />
              </Button>
              <Button asChild size="icon-sm" variant="outline" title="在浏览器打开视频">
                <a href={sourceUrl} target="_blank" rel="noreferrer" aria-label="在浏览器打开视频">
                  <ExternalLink className="h-4 w-4" />
                </a>
              </Button>
            </>
          ) : null}
          {canOpenFile && hasRevealTarget ? (
            isDesktop ? (
              <Button
                size="sm"
                variant="outline"
                title="在资源管理器中定位文件"
                aria-label="在资源管理器中定位文件"
                onClick={() => void handleReveal()}
              >
                <FolderOpen className="h-4 w-4" />
                定位文件
              </Button>
            ) : (
              <Button
                size="icon-sm"
                variant="outline"
                title="复制文件路径"
                aria-label="复制文件路径"
                onClick={() => void handleReveal()}
              >
                <FolderOpen className="h-4 w-4" />
              </Button>
            )
          ) : null}
          <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
            <AlertDialogTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                title="删除任务"
                aria-label="删除任务"
                disabled={busy}
                className="text-destructive hover:text-destructive"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>删除该任务？</AlertDialogTitle>
                <AlertDialogDescription>
                  「{task.title}」的任务记录将被删除，已下载的文件不会被删除。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-destructive text-white hover:bg-destructive/90"
                  onClick={() => onAction(task.id, "delete")}
                >
                  删除
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </Card>
  );
}
