import path from "node:path";

import type { AudioQualityKind } from "@/lib/types";
import { remuxToContainer } from "../ffmpeg";

/** 仅音频与视频附带的独立音频使用相同的封装/无损降级规则，不重复下载音轨。 */
export async function prepareAudioOutput(options: {
  source: string;
  tmpDir: string;
  kind?: AudioQualityKind;
  ffmpegAvailable: boolean;
  ffmpegPath: string;
  signal: AbortSignal;
}): Promise<{ source: string; format: "m4a" | "flac" | "m4s"; warning: string | null }> {
  const { source, tmpDir, kind, ffmpegAvailable, ffmpegPath, signal } = options;
  signal.throwIfAborted();
  const format = kind === "flac" ? "flac" : "m4a";
  if (ffmpegAvailable) {
    const output = path.join(tmpDir, "audio." + format);
    try {
      await remuxToContainer({ ffmpegPath, inputPath: source, outputPath: output, signal });
      signal.throwIfAborted();
      return { source: output, format, warning: null };
    } catch (error) {
      signal.throwIfAborted();
      console.warn("[worker] 音频转封装失败，保留原始音轨:", error);
    }
  }
  return {
    source,
    format: kind === "flac" ? "m4s" : "m4a",
    warning: kind === "flac" ? "ffmpeg 不可用或转封装失败，Hi-Res 无损音轨已保存为原始 m4s 分片" : null,
  };
}
