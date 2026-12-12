import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { errorToResponse, HttpError, queryValue } from "@/server/http";
import { getSettings } from "@/server/settings";
import { resolveYtDlpCommand } from "@/server/youtube/yt-dlp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stream a non-DRM YouTube video through an explicitly installed yt-dlp binary. */
export async function GET(request: Request) {
  try {
    const id = queryValue(request, "id")?.trim() ?? "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new HttpError("YouTube 视频链接无效", 400, "INVALID_YOUTUBE_URL");
    const settings = await getSettings();
    const binary = resolveYtDlpCommand(settings.ytDlpPath);
    const url = `https://www.youtube.com/watch?v=${id}`;
    const child = spawn(binary, [
      "--ignore-config", "--no-playlist", "--no-warnings", "--no-progress", "--quiet",
      "--format", "best[ext=mp4]/best", "--merge-output-format", "mp4", "--output", "-", "--", url,
    ], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError("未检测到 yt-dlp。请在设置页填写可执行文件路径，或设置 YT_DLP_PATH 环境变量；音视频合并需要 ffmpeg。", 503, "YTDLP_NOT_INSTALLED");
      }
      throw error;
    });
    const abort = () => child.kill("SIGTERM");
    request.signal.addEventListener("abort", abort, { once: true });
    child.once("close", (code) => {
      request.signal.removeEventListener("abort", abort);
      if (code !== 0 && !child.stdout.destroyed) child.stdout.destroy(new Error(stderr.trim() || `yt-dlp exited with ${code}`));
    });
    return new Response(Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>, {
      headers: {
        "Content-Type": "video/mp4",
        "Content-Disposition": `attachment; filename="youtube-${id}.mp4"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return errorToResponse(error);
  }
}
