import type { YtDlpInfo } from "@/lib/types";
import { runProcess } from "@/server/ffmpeg";

const CHECK_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 60_000;
type CacheEntry = { checkedAt: number; info: YtDlpInfo };
const globalScope = globalThis as typeof globalThis & { __bilidownYtDlpCache?: Map<string, CacheEntry> };
const cache = (globalScope.__bilidownYtDlpCache ??= new Map<string, CacheEntry>());

/** Detect the same configurable yt-dlp executable used by the YouTube download route. */
export function resolveYtDlpCommand(configuredPath: string | null | undefined): string {
  return configuredPath?.trim() || process.env.YT_DLP_PATH?.trim() || "yt-dlp";
}

export async function detectYtDlp(configuredPath: string | null | undefined): Promise<YtDlpInfo> {
  const command = resolveYtDlpCommand(configuredPath);
  const cached = cache.get(command);
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) return cached.info;

  let info: YtDlpInfo;
  try {
    const result = await runProcess(command, ["--version"], { timeoutMs: CHECK_TIMEOUT_MS });
    const version = result.stdout.trim().split(/\r?\n/, 1)[0];
    info = result.code === 0 && version
      ? { available: true, version, path: command }
      : { available: false, path: command };
  } catch {
    info = { available: false, path: command };
  }
  cache.set(command, { checkedAt: Date.now(), info });
  return info;
}
