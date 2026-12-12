import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOOK_FILES = ["prepare-commit-msg", "commit-msg", "post-commit"];

function isInsideGitWorkTree(cwd) {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
}

export function setupGitHooks(cwd = process.cwd()) {
  if (!isInsideGitWorkTree(cwd)) {
    return false;
  }

  execFileSync("git", ["config", "core.hooksPath", ".githooks"], {
    cwd,
    stdio: "inherit",
  });

  if (process.platform !== "win32") {
    for (const hookName of HOOK_FILES) {
      const hookPath = path.join(cwd, ".githooks", hookName);
      if (fs.existsSync(hookPath)) {
        fs.chmodSync(hookPath, 0o755);
      }
    }
  }

  return true;
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  setupGitHooks(process.cwd());
}
