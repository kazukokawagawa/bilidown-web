import type { YoutubeQualityOption } from "@/server/youtube/yt-dlp";
import { errorToResponse, HttpError, queryValue } from "@/server/http";
import { detectFfmpeg } from "@/server/ffmpeg";
import { getSettings } from "@/server/settings";
import { detectYtDlp, getYoutubeFormatInfo } from "@/server/youtube/yt-dlp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/youtube/formats?id= — selectable video resolutions and a native audio-only stream. */
export async function GET(request: Request) {
  try {
    const id = queryValue(request, "id")?.trim() ?? "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new HttpError("YouTube 视频链接无效", 400, "INVALID_YOUTUBE_URL");
    const settings = await getSettings();
    const ytDlp = await detectYtDlp(settings.ytDlpPath);
    if (!ytDlp.available) {
      throw new HttpError("未检测到 yt-dlp。请在设置页填写可执行文件路径，或设置 YT_DLP_PATH 环境变量。", 503, "YTDLP_NOT_INSTALLED");
    }

    const [info, ffmpeg] = await Promise.all([
      getYoutubeFormatInfo(settings.ytDlpPath, id, request.signal),
      detectFfmpeg(settings.ffmpegPath),
    ]);
    const qualities: YoutubeQualityOption[] = info.qualities;
    if (qualities.length === 0 && !info.audio) {
      throw new HttpError("该视频没有可用于队列下载的视频或 M4A 音频格式。", 422, "YOUTUBE_FORMATS_UNAVAILABLE");
    }
    return Response.json({
      videoId: id,
      title: info.title,
      author: info.author,
      thumbnail: info.thumbnail,
      qualities,
      audio: info.audio,
      ffmpegAvailable: ffmpeg.available,
      mergeEnabled: settings.mergeWithFfmpeg,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "未检测到 yt-dlp") {
      return errorToResponse(new HttpError("未检测到 yt-dlp。请在设置页填写可执行文件路径，或设置 YT_DLP_PATH 环境变量。", 503, "YTDLP_NOT_INSTALLED"));
    }
    if (error instanceof Error && (error.message.startsWith("yt-dlp") || error.message.startsWith("yt-dlp "))) {
      return errorToResponse(new HttpError(error.message.slice(0, 800), 502, "YOUTUBE_FORMATS_UNAVAILABLE"));
    }
    return errorToResponse(error);
  }
}
