import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  bumpVersion,
  hasSkipBumpTag,
  parseVersion,
  resolveBumpTypeFromMessage,
  updateConstantsContent,
  updatePackageJsonContent,
  updatePackageLockContent,
  updatePkgbuildContent,
} from "./bump-version.mjs";
import { setupGitHooks } from "./setup-git-hooks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("version bump unit helpers", () => {
  it("parses and bumps semantic versions", () => {
    assert.deepEqual(parseVersion("0.2.0"), { major: 0, minor: 2, patch: 0 });
    assert.equal(bumpVersion("0.2.0", "patch"), "0.2.1");
    assert.equal(bumpVersion("0.2.9", "minor"), "0.3.0");
    assert.equal(bumpVersion("0.3.5", "major"), "1.0.0");
    assert.equal(bumpVersion("1.0.0", "2.4.8"), "2.4.8");
    assert.throws(() => parseVersion("v0.2.0"));
    assert.throws(() => bumpVersion("0.2.0", "invalid"));
  });

  it("resolves bump tags and skip tags while ignoring git comment lines", () => {
    assert.equal(resolveBumpTypeFromMessage("feat: something"), "patch");
    assert.equal(resolveBumpTypeFromMessage("feat: add api [minor]"), "minor");
    assert.equal(resolveBumpTypeFromMessage("feat!: breaking [MAJOR]"), "major");
    assert.equal(resolveBumpTypeFromMessage("fix: bug\n# [major] in comment"), "patch");
    assert.equal(hasSkipBumpTag("docs: typo [skip-bump]"), true);
    assert.equal(hasSkipBumpTag("docs: typo [NO-BUMP]"), true);
    assert.equal(hasSkipBumpTag("docs: typo\n# [skip-bump] comment"), false);
  });

  it("surgically updates package.json while preserving CRLF and LF", () => {
    const crlfInput = '{\r\n  "name": "demo",\r\n  "version": "0.2.0",\r\n  "private": true\r\n}\r\n';
    const crlfOut = updatePackageJsonContent(crlfInput, "0.2.1");
    assert.equal(
      crlfOut,
      '{\r\n  "name": "demo",\r\n  "version": "0.2.1",\r\n  "private": true\r\n}\r\n'
    );

    const lfInput = '{\n  "name": "demo",\n  "version": "0.2.0"\n}\n';
    const lfOut = updatePackageJsonContent(lfInput, "0.3.0");
    assert.equal(lfOut, '{\n  "name": "demo",\n  "version": "0.3.0"\n}\n');
  });

  it("surgically updates only root and packages[''] versions in package-lock.json", () => {
    const lockInput = [
      "{",
      '  "name": "demo",',
      '  "version": "0.2.0",',
      '  "lockfileVersion": 3,',
      '  "packages": {',
      '    "": {',
      '      "name": "demo",',
      '      "version": "0.2.0"',
      "    },",
      '    "node_modules/other-pkg": {',
      '      "version": "0.2.0"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\r\n");

    const lockOut = updatePackageLockContent(lockInput, "0.2.1");
    const parsed = JSON.parse(lockOut);
    assert.equal(parsed.version, "0.2.1");
    assert.equal(parsed.packages[""].version, "0.2.1");
    assert.equal(parsed.packages["node_modules/other-pkg"].version, "0.2.0");
    assert.equal(lockOut.includes("\r\n"), true);
  });

  it("updates PKGBUILD and constants.ts cleanly", () => {
    const pkgbuild = "pkgname=bilidown\npkgver=0.2.0\npkgrel=1\n";
    assert.equal(updatePkgbuildContent(pkgbuild, "1.2.3"), "pkgname=bilidown\npkgver=1.2.3\npkgrel=1\n");

    const constants = 'export const APP_NAME = "bilidown";\nexport const APP_VERSION = "0.2.0";\n';
    assert.equal(
      updateConstantsContent(constants, "1.2.3"),
      'export const APP_NAME = "bilidown";\nexport const APP_VERSION = "1.2.3";\n'
    );
  });
});

describe("git hook integration", () => {
  const tempDirs = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function git(cwd, args, extraEnv = {}) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  function gitResult(cwd, args, extraEnv = {}) {
    return spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
    });
  }

  function readVersionsFromHead(cwd) {
    const pkg = JSON.parse(git(cwd, ["show", "HEAD:package.json"]));
    const lock = JSON.parse(git(cwd, ["show", "HEAD:package-lock.json"]));
    const pkgbuild = git(cwd, ["show", "HEAD:packaging/arch/PKGBUILD"]);
    const constants = git(cwd, ["show", "HEAD:src/lib/constants.ts"]);

    const pkgbuildMatch = /^pkgver=([^\r\n]+)/m.exec(pkgbuild);
    const constantsMatch = /^export const APP_VERSION = "([^"]+)";/m.exec(constants);

    return {
      packageJson: pkg.version,
      packageLockRoot: lock.version,
      packageLockEntry: lock.packages[""].version,
      packageLockNested: lock.packages["node_modules/other-pkg"].version,
      pkgbuild: pkgbuildMatch?.[1],
      constants: constantsMatch?.[1],
    };
  }

  function createFixtureRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bilidown-version-hook-"));
    tempDirs.push(dir);

    fs.mkdirSync(path.join(dir, ".githooks"), { recursive: true });
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packaging", "arch"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src", "lib"), { recursive: true });

    fs.copyFileSync(
      path.join(REPO_ROOT, ".githooks", "prepare-commit-msg"),
      path.join(dir, ".githooks", "prepare-commit-msg")
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, ".githooks", "commit-msg"),
      path.join(dir, ".githooks", "commit-msg")
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, ".githooks", "post-commit"),
      path.join(dir, ".githooks", "post-commit")
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, "scripts", "bump-version.mjs"),
      path.join(dir, "scripts", "bump-version.mjs")
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, "scripts", "setup-git-hooks.mjs"),
      path.join(dir, "scripts", "setup-git-hooks.mjs")
    );

    fs.writeFileSync(
      path.join(dir, "package.json"),
      '{\r\n  "name": "bilidown-web",\r\n  "version": "0.2.0",\r\n  "private": true\r\n}\r\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "package-lock.json"),
      [
        "{",
        '  "name": "bilidown-web",',
        '  "version": "0.2.0",',
        '  "lockfileVersion": 3,',
        '  "packages": {',
        '    "": {',
        '      "name": "bilidown-web",',
        '      "version": "0.2.0"',
        "    },",
        '    "node_modules/other-pkg": {',
        '      "version": "0.2.0"',
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "packaging", "arch", "PKGBUILD"),
      "pkgname=bilidown\npkgver=0.2.0\npkgrel=1\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "lib", "constants.ts"),
      'export const APP_NAME = "bilidown";\nexport const APP_VERSION = "0.2.0";\n',
      "utf8"
    );
    fs.writeFileSync(path.join(dir, "notes.txt"), "v0\n", "utf8");

    git(dir, ["init"]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    assert.equal(setupGitHooks(dir), true);

    return dir;
  }

  it("handles initial commit, patch/minor/major, amend, commit -a, partial commit, skips, manual bump, and unstaged conflict", () => {
    const dir = createFixtureRepo();

    // 1. Initial commit keeps 0.2.0
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "chore: init"]);
    assert.deepEqual(readVersionsFromHead(dir), {
      packageJson: "0.2.0",
      packageLockRoot: "0.2.0",
      packageLockEntry: "0.2.0",
      packageLockNested: "0.2.0",
      pkgbuild: "0.2.0",
      constants: "0.2.0",
    });
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 2. Normal commit bumps patch -> 0.2.1 and preserves CRLF / LF
    fs.writeFileSync(path.join(dir, "notes.txt"), "v1\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "-m", "fix: bug"]);
    assert.deepEqual(readVersionsFromHead(dir), {
      packageJson: "0.2.1",
      packageLockRoot: "0.2.1",
      packageLockEntry: "0.2.1",
      packageLockNested: "0.2.0",
      pkgbuild: "0.2.1",
      constants: "0.2.1",
    });
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");
    assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8").includes("\r\n"), true);
    assert.equal(
      fs.readFileSync(path.join(dir, "packaging", "arch", "PKGBUILD"), "utf8").includes("\r"),
      false
    );
    assert.equal(
      fs.readFileSync(path.join(dir, "src", "lib", "constants.ts"), "utf8").includes("\r"),
      false
    );

    // 3. [minor] tag -> 0.3.0
    fs.writeFileSync(path.join(dir, "notes.txt"), "v2\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "-m", "feat: add feature [minor]"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "0.3.0");
    assert.equal(readVersionsFromHead(dir).constants, "0.3.0");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 4. [major] tag -> 1.0.0
    fs.writeFileSync(path.join(dir, "notes.txt"), "v3\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "-m", "feat: breaking [major]"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.0");
    assert.equal(readVersionsFromHead(dir).pkgbuild, "1.0.0");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 5. --amend does not bump -> stays 1.0.0
    git(dir, ["commit", "--amend", "--no-edit"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.0");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 6. git commit -a -> 1.0.1
    fs.writeFileSync(path.join(dir, "notes.txt"), "v4\n", "utf8");
    git(dir, ["commit", "-a", "-m", "chore: commit all"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.1");
    assert.equal(readVersionsFromHead(dir).constants, "1.0.1");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 7. Partial commit (git commit <file> -m ...) preserves unrelated staged & unstaged files
    fs.writeFileSync(path.join(dir, "staged.txt"), "staged\n", "utf8");
    git(dir, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(dir, "unstaged.txt"), "unstaged\n", "utf8");
    fs.writeFileSync(path.join(dir, "notes.txt"), "v5\n", "utf8");
    git(dir, ["commit", "notes.txt", "-m", "feat: partial"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.2");
    assert.equal(readVersionsFromHead(dir).constants, "1.0.2");
    const headTreeFiles = git(dir, ["ls-tree", "--name-only", "-r", "HEAD"]).split(/\r?\n/);
    assert.equal(headTreeFiles.includes("staged.txt"), false);
    assert.equal(headTreeFiles.includes("unstaged.txt"), false);
    const partialStatus = git(dir, ["status", "--porcelain"]).trim().split(/\r?\n/).sort();
    assert.deepEqual(partialStatus, ["?? unstaged.txt", "A  staged.txt"]);
    git(dir, ["reset", "HEAD", "staged.txt"]);
    fs.rmSync(path.join(dir, "staged.txt"));
    fs.rmSync(path.join(dir, "unstaged.txt"));

    // 8. --no-verify -> stays 1.0.2
    fs.writeFileSync(path.join(dir, "notes.txt"), "v6\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "--no-verify", "-m", "chore: no verify"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.2");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 9. Normal commit right after --no-verify -> 1.0.3 (no stale BILIDOWN_COMMIT_SOURCE)
    fs.writeFileSync(path.join(dir, "notes.txt"), "v7\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "-m", "fix: after no-verify"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.3");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 10. SKIP_VERSION_BUMP=1 and [skip-bump] -> stay 1.0.3
    fs.writeFileSync(path.join(dir, "notes.txt"), "v8\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "-m", "chore: skip env"], { SKIP_VERSION_BUMP: "1" });
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.3");

    fs.writeFileSync(path.join(dir, "notes.txt"), "v9\n", "utf8");
    git(dir, ["add", "notes.txt"]);
    git(dir, ["commit", "-m", "chore: skip tag [skip-bump]"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.0.3");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 11. Manual bump -> commit does not double bump
    execFileSync("node", [path.join(dir, "scripts", "bump-version.mjs"), "minor"], {
      cwd: dir,
      encoding: "utf8",
    });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "release: 1.1.0"]);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.1.0");
    assert.equal(readVersionsFromHead(dir).constants, "1.1.0");
    assert.equal(git(dir, ["status", "--porcelain"]).trim(), "");

    // 12. Unstaged modification in package.json aborts commit without mutating files
    const pkgBefore = fs.readFileSync(path.join(dir, "package.json"), "utf8");
    const dirtyPkg = pkgBefore.replace('"private": true', '"private": false');
    fs.writeFileSync(path.join(dir, "package.json"), dirtyPkg, "utf8");
    fs.writeFileSync(path.join(dir, "notes.txt"), "v10\n", "utf8");
    git(dir, ["add", "notes.txt"]);

    const failed = gitResult(dir, ["commit", "-m", "feat: should abort"]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /未暂存/);
    assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8"), dirtyPkg);
    assert.equal(readVersionsFromHead(dir).packageJson, "1.1.0");
  });
});
