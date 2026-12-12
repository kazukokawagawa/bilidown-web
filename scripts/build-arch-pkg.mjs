import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const RELEASE_DIR = path.join(ROOT, "release");
const LINUX_UNPACKED = path.join(RELEASE_DIR, "linux-unpacked");
const STANDALONE_DIR = path.join(ROOT, ".next", "standalone");
const STANDALONE_NODE_MODULES = path.join(STANDALONE_DIR, "node_modules");
const STAGE_DIR = path.join(RELEASE_DIR, ".arch-stage");
const ICON_PATH = path.join(ROOT, "electron", "assets", "logo.png");
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");

const DESKTOP_LAUNCHER = `#!/usr/bin/env bash
set -euo pipefail

XDG_CONFIG_HOME="\${XDG_CONFIG_HOME:-\$HOME/.config}"
FLAGS_FILE="\${XDG_CONFIG_HOME}/bilidown-flags.conf"
USER_FLAGS=()

if [[ -f "\${FLAGS_FILE}" ]]; then
  while IFS= read -r line; do
    line="\${line%%#*}"
    [[ -n "\${line// }" ]] && USER_FLAGS+=(\${line})
  done < "\${FLAGS_FILE}"
fi

exec /opt/bilidown/bilidown "\${USER_FLAGS[@]}" "$@"
`;

const DESKTOP_ENTRY = `[Desktop Entry]
Name=bilidown
Comment=多平台视频下载器（哔哩哔哩、抖音、TikTok、YouTube、X）
Exec=/usr/bin/bilidown %U
Icon=bilidown
Type=Application
Terminal=false
Categories=AudioVideo;Network;Utility;
MimeType=x-scheme-handler/bilidown;
StartupWMClass=bilidown
`;

function assertInputsExist() {
  const required = [
    path.join(LINUX_UNPACKED, "bilidown"),
    path.join(LINUX_UNPACKED, "resources", "app.asar"),
    path.join(LINUX_UNPACKED, "resources", "app", "server.js"),
    ICON_PATH,
    PACKAGE_JSON_PATH,
  ];
  for (const file of required) {
    if (!fs.existsSync(file)) {
      throw new Error(`缺少必需文件：${file}（请先运行 npm run electron:pack:linux）`);
    }
  }
}

function isElfBinary(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    return (
      bytesRead === 4 &&
      header[0] === 0x7f &&
      header[1] === 0x45 &&
      header[2] === 0x4c &&
      header[3] === 0x46
    );
  } finally {
    fs.closeSync(fd);
  }
}

function isSkippedEntry(name, relPosix) {
  if (/sharp-win32/i.test(name) || /sharp-win32/i.test(relPosix)) {
    return true;
  }
  const lower = name.toLowerCase();
  return lower.endsWith(".dll") || lower.endsWith(".exe");
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function resolveSymlinkTarget(sourceAbsPath, sourcePkgPath, rawTarget) {
  if (/sharp-win32/i.test(rawTarget)) {
    return null;
  }
  const resolvedAbs = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(path.dirname(sourceAbsPath), rawTarget);

  let targetPkgPath = null;
  if (isInsideDir(LINUX_UNPACKED, resolvedAbs)) {
    const rel = path.relative(LINUX_UNPACKED, resolvedAbs);
    targetPkgPath = rel ? `opt/bilidown/${toPosix(rel)}` : "opt/bilidown";
  } else if (isInsideDir(STANDALONE_NODE_MODULES, resolvedAbs)) {
    const rel = path.relative(STANDALONE_NODE_MODULES, resolvedAbs);
    targetPkgPath = rel
      ? `opt/bilidown/resources/app/node_modules/${toPosix(rel)}`
      : "opt/bilidown/resources/app/node_modules";
  } else if (isInsideDir(STANDALONE_DIR, resolvedAbs)) {
    const rel = path.relative(STANDALONE_DIR, resolvedAbs);
    targetPkgPath = rel
      ? `opt/bilidown/resources/app/${toPosix(rel)}`
      : "opt/bilidown/resources/app";
  } else {
    throw new Error(`符号链接指向包外部路径：${sourcePkgPath} -> ${rawTarget} (${resolvedAbs})`);
  }

  const linkTarget = path.posix.relative(path.posix.dirname(sourcePkgPath), targetPkgPath);
  if (!linkTarget || linkTarget.startsWith("/") || linkTarget.includes("\\") || linkTarget.includes(":")) {
    throw new Error(`无效的相对符号链接目标：${sourcePkgPath} -> ${linkTarget}`);
  }
  return { linkTarget, targetPkgPath };
}

function collectEntries() {
  /** @type {Map<string, { type: 'dir' | 'file' | 'symlink', pkgPath: string, mode: number, sourcePath?: string, size?: number, data?: Buffer, linkname?: string, resolvedTarget?: string }>} */
  const entries = new Map();

  function ensureDir(dirPkgPath) {
    const clean = dirPkgPath.replace(/\/+$/, "");
    if (!clean) return;
    const parts = clean.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const current = parts.slice(0, i).join("/");
      if (!entries.has(current)) {
        entries.set(current, {
          type: "dir",
          pkgPath: `${current}/`,
          mode: 0o755,
        });
      }
    }
  }

  function walk(absDir, relPosix) {
    const dirents = fs.readdirSync(absDir, { withFileTypes: true });
    for (const dirent of dirents) {
      const childRel = relPosix ? `${relPosix}/${dirent.name}` : dirent.name;
      if (isSkippedEntry(dirent.name, childRel)) {
        continue;
      }
      const absPath = path.join(absDir, dirent.name);
      const pkgPath = `opt/bilidown/${childRel}`;
      const stat = fs.lstatSync(absPath);

      if (stat.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(absPath);
        const resolved = resolveSymlinkTarget(absPath, pkgPath, rawTarget);
        if (!resolved) continue;
        ensureDir(path.posix.dirname(pkgPath));
        entries.set(pkgPath, {
          type: "symlink",
          pkgPath,
          mode: 0o777,
          linkname: resolved.linkTarget,
          resolvedTarget: resolved.targetPkgPath,
        });
      } else if (stat.isDirectory()) {
        ensureDir(pkgPath);
        walk(absPath, childRel);
      } else if (stat.isFile()) {
        ensureDir(path.posix.dirname(pkgPath));
        let mode = 0o644;
        if (pkgPath === "opt/bilidown/chrome-sandbox") {
          mode = 0o4755;
        } else if (isElfBinary(absPath)) {
          mode = 0o755;
        }
        entries.set(pkgPath, {
          type: "file",
          pkgPath,
          mode,
          sourcePath: absPath,
          size: stat.size,
        });
      }
    }
  }

  ensureDir("opt/bilidown");
  walk(LINUX_UNPACKED, "");

  // 系统集成文件（全部使用 LF 换行）
  const launcherBuf = Buffer.from(DESKTOP_LAUNCHER, "utf8");
  ensureDir("usr/bin");
  entries.set("usr/bin/bilidown", {
    type: "file",
    pkgPath: "usr/bin/bilidown",
    mode: 0o755,
    data: launcherBuf,
    size: launcherBuf.length,
  });

  const desktopBuf = Buffer.from(DESKTOP_ENTRY, "utf8");
  ensureDir("usr/share/applications");
  entries.set("usr/share/applications/bilidown.desktop", {
    type: "file",
    pkgPath: "usr/share/applications/bilidown.desktop",
    mode: 0o644,
    data: desktopBuf,
    size: desktopBuf.length,
  });

  const iconBuf = fs.readFileSync(ICON_PATH);
  ensureDir("usr/share/icons/hicolor/256x256/apps");
  entries.set("usr/share/icons/hicolor/256x256/apps/bilidown.png", {
    type: "file",
    pkgPath: "usr/share/icons/hicolor/256x256/apps/bilidown.png",
    mode: 0o644,
    data: iconBuf,
    size: iconBuf.length,
  });

  // 校验所有符号链接目标均存在于包内条目映射中
  for (const entry of entries.values()) {
    if (entry.type === "symlink") {
      const targetKey = entry.resolvedTarget.replace(/\/+$/, "");
      if (!entries.has(targetKey)) {
        throw new Error(`发现悬空符号链接：${entry.pkgPath} -> ${entry.resolvedTarget}`);
      }
    }
  }

  const sortedKeys = Array.from(entries.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sortedKeys.map((key) => entries.get(key));
}

function isPureAscii(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function toSafeAscii(str, maxBytes) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out += code <= 0x7f ? str[i] : "_";
    if (out.length >= maxBytes) break;
  }
  return out;
}

function formatPaxRecord(key, value) {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  let len = body.length + 1;
  while (true) {
    const digits = String(len);
    const total = digits.length + body.length;
    if (total === len) {
      return Buffer.concat([Buffer.from(digits, "ascii"), body]);
    }
    len = total;
  }
}

function buildUstarHeader({ name, mode, size, mtime, typeflag, linkname = "" }) {
  const buf = Buffer.alloc(512, 0);
  buf.write(name.slice(0, 100), 0, "ascii");
  buf.write(`${(mode & 0o7777).toString(8).padStart(7, "0")}\0`, 100, "ascii");
  buf.write("0000000\0", 108, "ascii");
  buf.write("0000000\0", 116, "ascii");
  buf.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  buf.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, "ascii");
  buf.write("        ", 148, "ascii");
  buf.write(typeflag, 156, "ascii");
  if (linkname) {
    buf.write(linkname.slice(0, 100), 157, "ascii");
  }
  buf.write("ustar\0", 257, "ascii");
  buf.write("00", 263, "ascii");
  buf.write("root", 265, "ascii");
  buf.write("root", 297, "ascii");
  buf.write("0000000\0", 329, "ascii");
  buf.write("0000000\0", 337, "ascii");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return buf;
}

function writeChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.removeListener("error", onError);
    };
    stream.once("error", onError);
    const ok = stream.write(chunk, () => {
      cleanup();
      resolve();
    });
    if (!ok) {
      // write callback already waits until flushed; keep backpressure tidy
    }
  });
}

async function writeTarEntry(stream, entry, mtime) {
  const pathBytes = Buffer.byteLength(entry.pkgPath, "utf8");
  const linkStr = entry.linkname || "";
  const linkBytes = Buffer.byteLength(linkStr, "utf8");

  const needPaxPath = pathBytes > 100 || !isPureAscii(entry.pkgPath);
  const needPaxLink = entry.type === "symlink" && (linkBytes > 100 || !isPureAscii(linkStr));
  const size = entry.type === "file" ? entry.size : 0;
  const needPaxSize = size > 0o77777777777;

  let bytesWritten = 0;

  if (needPaxPath || needPaxLink || needPaxSize) {
    const paxParts = [];
    if (needPaxPath) paxParts.push(formatPaxRecord("path", entry.pkgPath));
    if (needPaxLink) paxParts.push(formatPaxRecord("linkpath", linkStr));
    if (needPaxSize) paxParts.push(formatPaxRecord("size", String(size)));
    const paxPayload = Buffer.concat(paxParts);

    const paxName = toSafeAscii(`PaxHeaders/${path.posix.basename(entry.pkgPath.replace(/\/+$/, "")) || "entry"}`, 100);
    const paxHeader = buildUstarHeader({
      name: paxName,
      mode: 0o644,
      size: paxPayload.length,
      mtime,
      typeflag: "x",
    });
    await writeChunk(stream, paxHeader);
    await writeChunk(stream, paxPayload);
    bytesWritten += paxHeader.length + paxPayload.length;
    const paxPad = (512 - (paxPayload.length % 512)) % 512;
    if (paxPad > 0) {
      await writeChunk(stream, Buffer.alloc(paxPad, 0));
      bytesWritten += paxPad;
    }
  }

  const typeflag = entry.type === "dir" ? "5" : entry.type === "symlink" ? "2" : "0";
  const header = buildUstarHeader({
    name: toSafeAscii(entry.pkgPath, 100),
    mode: entry.mode,
    size: needPaxSize ? 0 : size,
    mtime,
    typeflag,
    linkname: entry.type === "symlink" ? toSafeAscii(linkStr, 100) : "",
  });
  await writeChunk(stream, header);
  bytesWritten += header.length;

  if (entry.type === "file" && size > 0) {
    if (entry.data) {
      await writeChunk(stream, entry.data);
      bytesWritten += entry.data.length;
    } else if (entry.sourcePath) {
      const rs = fs.createReadStream(entry.sourcePath, { highWaterMark: 256 * 1024 });
      for await (const chunk of rs) {
        await writeChunk(stream, chunk);
        bytesWritten += chunk.length;
      }
    }
    const pad = (512 - (size % 512)) % 512;
    if (pad > 0) {
      await writeChunk(stream, Buffer.alloc(pad, 0));
      bytesWritten += pad;
    }
  }

  return bytesWritten;
}

function buildPkgInfo({ version, pkgrel, buildDate, totalSize }) {
  const lines = [
    `pkgname = bilidown`,
    `pkgbase = bilidown`,
    `pkgver = ${version}-${pkgrel}`,
    `pkgdesc = 多平台视频下载器（支持哔哩哔哩、抖音、TikTok、YouTube 与 X）`,
    `url = https://github.com/kazukokawagawa/bilidown-web`,
    `builddate = ${buildDate}`,
    `packager = bilidown-web contributors`,
    `size = ${totalSize}`,
    `arch = x86_64`,
    `license = custom`,
    `depend = alsa-lib`,
    `depend = at-spi2-core`,
    `depend = gtk3`,
    `depend = libdrm`,
    `depend = libnotify`,
    `depend = libxss`,
    `depend = libxtst`,
    `depend = mesa`,
    `depend = nss`,
    `depend = xdg-utils`,
    `optdepend = ffmpeg: 服务端高速无损合并音视频、内嵌字幕与音频转码`,
    `optdepend = yt-dlp: 支持 YouTube 与 X (Twitter) 视频解析与下载`,
    `optdepend = libappindicator-gtk3: 系统托盘图标支持`,
    "",
  ];
  return Buffer.from(lines.join("\n"), "utf8");
}

function runBsdtarMtree(payloadTarPath, mtreeOutPath) {
  const candidates = process.platform === "win32" ? ["tar.exe", "bsdtar", "tar"] : ["bsdtar", "tar"];
  const args = [
    "-czf",
    mtreeOutPath,
    "--format=mtree",
    "--options=!all,use-set,type,uid,gid,mode,time,size,md5,sha256,link",
    `@${payloadTarPath}`,
  ];
  let lastError = null;
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, args, { stdio: "pipe" });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`无法使用 bsdtar 生成 .MTREE：${lastError ? lastError.message : "未找到 tar 命令"}`);
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.once("finish", resolve);
    stream.end();
  });
}

async function main() {
  assertInputsExist();

  const pkgJson = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  const version = pkgJson.version || "0.2.0";
  const pkgrel = process.env.ARCH_PKGREL || "1";
  const buildDate = Math.floor(Date.now() / 1000);
  const outputName = `bilidown-${version}-${pkgrel}-x86_64.pkg.tar.zst`;
  const outputPath = path.join(RELEASE_DIR, outputName);

  console.log("[build-arch-pkg] 收集打包文件列表…");
  const entries = collectEntries();
  const totalInstalledBytes = entries.reduce((acc, entry) => acc + (entry.type === "file" ? entry.size : 0), 0);
  const pkgInfoBuf = buildPkgInfo({ version, pkgrel, buildDate, totalSize: totalInstalledBytes });

  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });

  const payloadTarPath = path.join(STAGE_DIR, "payload.tar");
  const mtreePath = path.join(STAGE_DIR, ".MTREE");

  try {
    // Pass 1: 写入 payload.tar（.PKGINFO + 全部 opt/ 和 usr/ 条目 + EOF）
    console.log(`[build-arch-pkg] 生成暂存归档（共 ${entries.length} 个条目，安装体积 ${(totalInstalledBytes / 1024 / 1024).toFixed(2)} MiB）…`);
    const tarStream = fs.createWriteStream(payloadTarPath);
    const pkgInfoEntry = {
      type: "file",
      pkgPath: ".PKGINFO",
      mode: 0o644,
      data: pkgInfoBuf,
      size: pkgInfoBuf.length,
    };
    const afterPkgInfoOffset = await writeTarEntry(tarStream, pkgInfoEntry, buildDate);
    for (const entry of entries) {
      await writeTarEntry(tarStream, entry, buildDate);
    }
    await writeChunk(tarStream, Buffer.alloc(1024, 0));
    await closeStream(tarStream);

    // Pass 2: 使用 bsdtar 从 payload.tar 生成 gzipped .MTREE
    console.log("[build-arch-pkg] 使用 bsdtar 生成 .MTREE 元数据…");
    runBsdtarMtree(payloadTarPath, mtreePath);
    const mtreeBuf = fs.readFileSync(mtreePath);

    // Pass 3: 拼装 .PKGINFO + .MTREE + payload.tar[afterPkgInfoOffset..] 并压缩为 .pkg.tar.zst
    console.log(`[build-arch-pkg] 压缩输出 ${outputName}…`);
    fs.rmSync(outputPath, { force: true });
    const zstd = zlib.createZstdCompress({
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 9 },
    });
    const outStream = fs.createWriteStream(outputPath);
    const pipeDone = new Promise((resolve, reject) => {
      zstd.once("error", reject);
      outStream.once("error", reject);
      outStream.once("finish", resolve);
    });
    zstd.pipe(outStream);

    const pkgInfoTarReader = fs.createReadStream(payloadTarPath, { start: 0, end: afterPkgInfoOffset - 1 });
    for await (const chunk of pkgInfoTarReader) {
      await writeChunk(zstd, chunk);
    }

    await writeTarEntry(
      zstd,
      {
        type: "file",
        pkgPath: ".MTREE",
        mode: 0o644,
        data: mtreeBuf,
        size: mtreeBuf.length,
      },
      buildDate,
    );

    const restReader = fs.createReadStream(payloadTarPath, { start: afterPkgInfoOffset });
    for await (const chunk of restReader) {
      await writeChunk(zstd, chunk);
    }

    zstd.end();
    await pipeDone;

    const finalStat = fs.statSync(outputPath);
    console.log(`[build-arch-pkg] 完成：${outputPath} (${(finalStat.size / 1024 / 1024).toFixed(2)} MiB)`);
  } finally {
    fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[build-arch-pkg] 构建失败:", error);
  process.exit(1);
});
