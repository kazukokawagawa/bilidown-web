"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Download, ExternalLink, Loader2, PlayCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, getErrorMessage } from "@/lib/api-client";

export function TwitterResultPanel({ statusId }: { statusId: string }) {
  const router = useRouter();
  const [queueing, setQueueing] = useState(false);
  const postUrl = "https://x.com/i/status/" + statusId;

  async function addToQueue() {
    if (queueing) return;
    setQueueing(true);
    try {
      await api.tasks.create({
        source: "twitter",
        bvid: statusId,
        aid: 0,
        cid: 0,
        page: 1,
        title: `X 视频 ${statusId}`,
        partTitle: `X 视频 ${statusId}`,
        cover: "",
        upName: "",
        qn: 0,
        qualityName: "最佳画质",
        codec: "avc",
        downloadVideo: true,
        saveAudio: false,
        saveSubtitles: false,
        saveDanmaku: false,
        sourceUrl: postUrl,
      });
      toast.success("已加入下载队列");
      router.push("/downloads");
    } catch (error) {
      toast.error(getErrorMessage(error));
      setQueueing(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><PlayCircle className="h-5 w-5" />X（Twitter）视频</CardTitle>
        <CardDescription>帖子编号：{statusId}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">由本机/部署服务器上的 yt-dlp 下载，并加入任务队列。仅用于下载你拥有或已获授权、且可公开访问的内容。</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void addToQueue()} disabled={queueing}>
            {queueing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
            {queueing ? "加入中…" : "加入下载队列"}
          </Button>
          <Button asChild variant="outline">
            <a href={postUrl} target="_blank" rel="noreferrer"><ExternalLink className="mr-2 h-4 w-4" />在 X 打开</a>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}