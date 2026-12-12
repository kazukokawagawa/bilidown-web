import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const VALID_BUMP_TYPES = new Set(["major", "minor", "patch"]);

const MANAGED_FILES = [
  "package.json",
  "package-lock.json",
  "packaging/arch/PKGBUILD",
  "src/lib/constants.ts",
];

const GIT_OPERATION_MARKERS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

const SKIP_COMMIT_SOURCES = new Set(["commit", "merge", "squash"]);

export function parseVersion(version) {
  if (typeof version !== "string") {
    throw new Error(`Invalid version: ${String(version)}`);
  }
  const match = SEMVER_RE.exec(version.trim());
  if (!match) {
    throw new Error(`Invalid semantic version "${version}", expected x.y.z`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

export function bumpVersion(current, target = "patch") {
  const parsed = parseVersion(current);
  const normalized = String(target).trim();

  if (SEMVER_RE.test(normalized)) {
    parseVersion(normalized);
    return normalized;
  }

  switch (normalized) {
    case "major":
      return `${parsed.major + 1}.0.0`;
    case "minor":
      return `${parsed.major}.${parsed.minor + 1}.0`;
    case "patch":
      return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
    default:
      throw new Error(`Unsupported bump type "${target}", expected patch | minor | major | x.y.z`);
  }
}

function stripCommentLines(message) {
  return String(message)
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"))
    .join("\n");
}

export function hasSkipBumpTag(message) {
  const cleaned = stripCommentLines(message);
  return /\[(skip-bump|no-bump)\]/i.test(cleaned);
}

export function resolveBumpTypeFromMessage(message) {
  const cleaned = stripCommentLines(message);
  if (/\[major\]/i.test(cleaned)) return "major";
  if (/\[minor\]/i.test(cleaned)) return "minor";
  if (/\[patch\]/i.test(cleaned)) return "patch";
  return "patch";
}

export function updatePackageJsonContent(content, nextVersion) {
  parseVersion(nextVersion);
  const parsed = JSON.parse(content);
  const oldVersion = parsed?.version;
  if (typeof oldVersion !== "string") {
    throw new Error("package.json is missing a string version field");
  }
  if (oldVersion === nextVersion) {
    return content;
  }

  const pattern = /^([ \t]*"version"\s*:\s*")([^"]+)(")/m;
  const match = pattern.exec(content);
  if (!match || match[2] !== oldVersion) {
    throw new Error("Could not locate root version field in package.json");
  }

  return (
    content.slice(0, match.index) +
    match[1] +
    nextVersion +
    match[3] +
    content.slice(match.index + match[0].length)
  );
}

export function updatePackageLockContent(content, nextVersion) {
  parseVersion(nextVersion);
  const parsed = JSON.parse(content);
  const oldRootVersion = parsed?.version;
  const oldRootPkgVersion = parsed?.packages?.[""]?.version;

  let updated = content;

  if (typeof oldRootVersion === "string" && oldRootVersion !== nextVersion) {
    const rootPattern = /^([ \t]*"version"\s*:\s*")([^"]+)(")/m;
    const rootMatch = rootPattern.exec(updated);
    if (!rootMatch || rootMatch[2] !== oldRootVersion) {
      throw new Error("Could not locate root version field in package-lock.json");
    }
    updated =
      updated.slice(0, rootMatch.index) +
      rootMatch[1] +
      nextVersion +
      rootMatch[3] +
      updated.slice(rootMatch.index + rootMatch[0].length);
  }

  if (typeof oldRootPkgVersion === "string" && oldRootPkgVersion !== nextVersion) {
    const packagesMatch = /"packages"\s*:\s*\{/.exec(updated);
    if (!packagesMatch) {
      throw new Error('Could not locate "packages" object in package-lock.json');
    }
    const packagesStart = packagesMatch.index + packagesMatch[0].length;
    const rootEntryMatch = /""\s*:\s*\{/.exec(updated.slice(packagesStart));
    if (!rootEntryMatch) {
      throw new Error('Could not locate packages[""] entry in package-lock.json');
    }
    const rootEntryStart = packagesStart + rootEntryMatch.index + rootEntryMatch[0].length;
    const pkgVersionPattern = /("version"\s*:\s*")([^"]+)(")/;
    const pkgVersionMatch = pkgVersionPattern.exec(updated.slice(rootEntryStart));
    if (!pkgVersionMatch || pkgVersionMatch[2] !== oldRootPkgVersion) {
      throw new Error('Could not locate packages[""].version in package-lock.json');
    }
    const replaceAt = rootEntryStart + pkgVersionMatch.index;
    updated =
      updated.slice(0, replaceAt) +
      pkgVersionMatch[1] +
      nextVersion +
      pkgVersionMatch[3] +
      updated.slice(replaceAt + pkgVersionMatch[0].length);
  }

  return updated;
}

export function updatePkgbuildContent(content, nextVersion) {
  parseVersion(nextVersion);
  const pattern = /^(pkgver=)([^\r\n]+)/m;
  const match = pattern.exec(content);
  if (!match) {
    throw new Error("Could not locate pkgver= line in packaging/arch/PKGBUILD");
  }
  if (match[2].trim() === nextVersion) {
    return content;
  }
  return (
    content.slice(0, match.index) +
    match[1] +
    nextVersion +
    content.slice(match.index + match[0].length)
  );
}

export function updateConstantsContent(content, nextVersion) {
  parseVersion(nextVersion);
  const pattern = /^(export const APP_VERSION = ")([^"]+)(";)/m;
  const match = pattern.exec(content);
  if (!match) {
    throw new Error("Could not locate APP_VERSION in src/lib/constants.ts");
  }
  if (match[2] === nextVersion) {
    return content;
  }
  return (
    content.slice(0, match.index) +
    match[1] +
    nextVersion +
    match[3] +
    content.slice(match.index + match[0].length)
  );
}

const FILE_UPDATERS = {
  "package.json": updatePackageJsonContent,
  "package-lock.json": updatePackageLockContent,
  "packaging/arch/PKGBUILD": updatePkgbuildContent,
  "src/lib/constants.ts": updateConstantsContent,
};

function runGit(root, args, extraEnv) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveGitPath(root, gitPathName) {
  const raw = runGit(root, ["rev-parse", "--git-path", gitPathName]).trim();
  return path.isAbsolute(raw) ? raw : path.resolve(root, raw);
}

function getExistingManagedFiles(root) {
  return MANAGED_FILES.filter((relPath) => fs.existsSync(path.join(root, relPath)));
}

function readPackageVersion(root) {
  const pkgPath = path.join(root, "package.json");
  const raw = fs.readFileSync(pkgPath, "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed?.version !== "string") {
    throw new Error("package.json does not contain a valid version string");
  }
  return parsed.version;
}

function readHeadPackageVersion(root) {
  try {
    const raw = runGit(root, ["show", "HEAD:package.json"]);
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

export function syncVersionFiles(root, targetVersion) {
  parseVersion(targetVersion);
  const changedFiles = [];

  for (const relPath of getExistingManagedFiles(root)) {
    const absPath = path.join(root, relPath);
    const original = fs.readFileSync(absPath, "utf8");
    const updater = FILE_UPDATERS[relPath];
    const updated = updater(original, targetVersion);
    if (updated !== original) {
      fs.writeFileSync(absPath, updated, "utf8");
      changedFiles.push(relPath);
    }
  }

  return changedFiles;
}

function consumePendingBump(root) {
  const pendingPath = resolveGitPath(root, "BILIDOWN_PENDING_BUMP");
  if (!fs.existsSync(pendingPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(pendingPath, "utf8");
    return JSON.parse(raw);
  } finally {
    fs.rmSync(pendingPath, { force: true });
  }
}

function consumeCommitSource(root) {
  const sourcePath = resolveGitPath(root, "BILIDOWN_COMMIT_SOURCE");
  if (!fs.existsSync(sourcePath)) {
    return "";
  }
  try {
    return fs.readFileSync(sourcePath, "utf8").trim();
  } finally {
    fs.rmSync(sourcePath, { force: true });
  }
}

function hasActiveGitOperation(root) {
  return GIT_OPERATION_MARKERS.some((marker) => fs.existsSync(resolveGitPath(root, marker)));
}

function runCommitMsgHook(root, commitMsgFile) {
  if (process.env.SKIP_VERSION_BUMP === "1" || process.env.SKIP_VERSION_BUMP === "true") {
    return;
  }

  const commitSource = consumeCommitSource(root);
  if (SKIP_COMMIT_SOURCES.has(commitSource)) {
    return;
  }

  if (hasActiveGitOperation(root)) {
    return;
  }

  if (!commitMsgFile || !fs.existsSync(commitMsgFile)) {
    return;
  }

  const commitMessage = fs.readFileSync(commitMsgFile, "utf8");
  if (hasSkipBumpTag(commitMessage)) {
    return;
  }

  const stagedFiles = runGit(root, ["diff", "--cached", "--name-only"]).trim();
  if (!stagedFiles) {
    return;
  }

  const existingManaged = getExistingManagedFiles(root);
  if (existingManaged.length === 0) {
    return;
  }

  const unstagedManaged = runGit(root, ["diff", "--name-only", "--", ...existingManaged])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (unstagedManaged.length > 0) {
    console.error(
      `[version-bump] 检测到以下版本文件存在未暂存的修改：${unstagedManaged.join(", ")}。请先暂存或贮藏这些文件，或设置 SKIP_VERSION_BUMP=1 跳过自动更新。`
    );
    process.exit(1);
  }

  const currentVersion = readPackageVersion(root);
  const headVersion = readHeadPackageVersion(root);

  let payload;
  if (headVersion === null) {
    payload = { current: currentVersion, next: currentVersion, mode: "init" };
  } else if (currentVersion !== headVersion) {
    payload = { current: currentVersion, next: currentVersion, mode: "manual" };
  } else {
    const envBump = process.env.BUMP_TYPE?.trim().toLowerCase();
    const bumpType = VALID_BUMP_TYPES.has(envBump)
      ? envBump
      : resolveBumpTypeFromMessage(commitMessage);
    const next = bumpVersion(currentVersion, bumpType);
    payload = { current: currentVersion, next, mode: "auto" };
  }

  const pendingPath = resolveGitPath(root, "BILIDOWN_PENDING_BUMP");
  fs.writeFileSync(pendingPath, JSON.stringify(payload), "utf8");
}

function runPostCommitHook(root) {
  if (process.env.SKIP_VERSION_BUMP === "1" || process.env.SKIP_VERSION_BUMP === "true") {
    return;
  }

  const payload = consumePendingBump(root);
  if (!payload || typeof payload.next !== "string") {
    return;
  }

  const { current, next, mode } = payload;
  const changed = syncVersionFiles(root, next);
  if (changed.length === 0) {
    return;
  }

  try {
    runGit(
      root,
      ["commit", "--amend", "--only", "--no-edit", "--no-verify", "--", ...changed],
      { SKIP_VERSION_BUMP: "1" }
    );
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error && error.stderr
        ? String(error.stderr)
        : String(error);
    console.error(`[version-bump] 自动修正提交版本文件失败：${stderr}`);
    process.exit(1);
  }

  if (mode === "auto") {
    console.log(`[version-bump] 版本号已自动更新：${current} -> ${next}`);
  } else if (mode === "manual") {
    console.log(`[version-bump] 检测到版本号已手动更新为 ${next}，已同步其余版本文件。`);
  }
}

function runCliMode(root, args) {
  const mode = args[0] || "patch";
  const currentVersion = readPackageVersion(root);

  if (mode === "--sync") {
    const changed = syncVersionFiles(root, currentVersion);
    if (changed.length > 0) {
      console.log(`[version-bump] 已同步版本 ${currentVersion} 到：${changed.join(", ")}`);
    } else {
      console.log(`[version-bump] 所有版本文件均已是 ${currentVersion}`);
    }
    return;
  }

  const nextVersion = bumpVersion(currentVersion, mode);
  const changed = syncVersionFiles(root, nextVersion);
  console.log(
    `[version-bump] 版本号已更新：${currentVersion} -> ${nextVersion}` +
      (changed.length > 0 ? `（已更新 ${changed.join(", ")}）` : "")
  );
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  const args = process.argv.slice(2);
  const root = process.cwd();
  if (args[0] === "--hook-commit-msg") {
    runCommitMsgHook(root, args[1]);
  } else if (args[0] === "--hook-post-commit") {
    runPostCommitHook(root);
  } else {
    runCliMode(root, args);
  }
}
