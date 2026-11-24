"use client";

import { Download, ExternalLink, PlayCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function TwitterResultPanel({ statusId }: { statusId: string }) {
  const postUrl = "https://x.com/i/status/" + statusId;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><PlayCircle className="h-5 w-5" />X（Twitter）视频</CardTitle>
        <CardDescription>帖子编号：{statusId}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">下载由本机/部署服务器上的 yt-dlp 提供。仅用于下载你拥有或已获授权、且可公开访问的内容。</p>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <a href={"/api/twitter/download?id=" + encodeURIComponent(statusId)}><Download className="mr-2 h-4 w-4" />下载视频</a>
          </Button>
          <Button asChild variant="outline">
            <a href={postUrl} target="_blank" rel="noreferrer"><ExternalLink className="mr-2 h-4 w-4" />在 X 打开</a>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}