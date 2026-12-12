import fs from "node:fs";
import path from "node:path";

/**
 * Next.js standalone 产物默认不包含静态资源，Electron 内置服务需要
 * 把 .next/static 与 public 复制进 .next/standalone 后再打包。
 */
const root = process.cwd();
const standalone = path.join(root, ".next", "standalone");

if (!fs.existsSync(path.join(standalone, "server.js"))) {
  console.error("[prepare-standalone] 未找到 .next/standalone/server.js，请先运行 next build");
  process.exit(1);
}

fs.mkdirSync(path.join(standalone, ".next"), { recursive: true });

const staticSource = path.join(root, ".next", "static");
if (fs.existsSync(staticSource)) {
  fs.cpSync(staticSource, path.join(standalone, ".next", "static"), { recursive: true, force: true });
}

const publicSource = path.join(root, "public");
if (fs.existsSync(publicSource)) {
  fs.cpSync(publicSource, path.join(standalone, "public"), { recursive: true, force: true });
}

/**
 * 列出指定 node_modules 目录下的包条目（展开 @scope 一级子目录），
 * 使用 lstatSync 确保在 Windows 下能准确识别 NTFS Junction 与符号链接。
 */
function listPackages(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (dirent.name === ".pnpm" || dirent.name === ".bin") continue;
    const fullPath = path.join(dir, dirent.name);
    const isLink = fs.lstatSync(fullPath).isSymbolicLink();
    if (dirent.name.startsWith("@") && !isLink && fs.statSync(fullPath).isDirectory()) {
      for (const sub of fs.readdirSync(fullPath, { withFileTypes: true })) {
        const subFull = path.join(fullPath, sub.name);
        entries.push({
          name: `${dirent.name}/${sub.name}`,
          fullPath: subFull,
          isLink: fs.lstatSync(subFull).isSymbolicLink(),
        });
      }
    } else {
      entries.push({ name: dirent.name, fullPath, isLink });
    }
  }
  return entries;
}

function getStoreNodeModulesDir(realPkgPath, pkgName) {
  return pkgName.includes("/") ? path.dirname(path.dirname(realPkgPath)) : path.dirname(realPkgPath);
}

function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function materializePackage(pkgName, realPkgPath, destDir, pnpmDir, hoisted, ancestors) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(realPkgPath, destDir, { recursive: true, dereference: true, force: true });

  const storeNm = getStoreNodeModulesDir(realPkgPath, pkgName);
  if (!isInsideDir(pnpmDir, storeNm)) return;

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(realPkgPath);

  for (const dep of listPackages(storeNm)) {
    const depReal = fs.realpathSync(dep.fullPath);
    if (depReal === realPkgPath) continue;
    if (hoisted.get(dep.name) === depReal) continue;
    if (nextAncestors.has(depReal)) continue;

    const nestedDest = path.join(destDir, "node_modules", ...dep.name.split("/"));
    materializePackage(dep.name, depReal, nestedDest, pnpmDir, hoisted, nextAncestors);
  }
}

/**
 * 将 pnpm 的 .pnpm + Junction 结构展平为无符号链接的标准 node_modules 目录，
 * 避免 electron-builder / 7-Zip 在打包 Windows Portable 时解引用损坏依赖树并触发路径超长。
 */
function flattenPnpmNodeModules(nodeModulesDir) {
  const pnpmDir = path.join(nodeModulesDir, ".pnpm");
  if (!fs.existsSync(pnpmDir)) return;

  const hoisted = new Map();

  for (const entry of listPackages(nodeModulesDir)) {
    hoisted.set(entry.name, fs.realpathSync(entry.fullPath));
  }

  for (const entry of listPackages(path.join(pnpmDir, "node_modules"))) {
    if (!hoisted.has(entry.name)) {
      hoisted.set(entry.name, fs.realpathSync(entry.fullPath));
    }
  }

  for (const storeEnt of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
    if (storeEnt.name === "node_modules" || !storeEnt.isDirectory()) continue;
    const storeNm = path.join(pnpmDir, storeEnt.name, "node_modules");
    for (const entry of listPackages(storeNm)) {
      if (!entry.isLink && !hoisted.has(entry.name)) {
        hoisted.set(entry.name, fs.realpathSync(entry.fullPath));
      }
    }
  }

  const stagingDir = path.join(path.dirname(nodeModulesDir), "node_modules.__flat__");
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  for (const [pkgName, realPkgPath] of hoisted) {
    const destDir = path.join(stagingDir, ...pkgName.split("/"));
    materializePackage(pkgName, realPkgPath, destDir, pnpmDir, hoisted, new Set());
  }

  fs.rmSync(nodeModulesDir, { recursive: true, force: true });
  fs.renameSync(stagingDir, nodeModulesDir);
  console.log(`[prepare-standalone] 已展平 pnpm node_modules（共 ${hoisted.size} 个顶层包，已移除 .pnpm 与符号链接）`);
}

// Turbopack 遇到动态路径访问时会把整个项目 trace 进 standalone（构建警告可见），
// 其中包含源码、构建配置、release/downloads/data/screenshots 等运行期不需要的文件。
// 这里用白名单只保留运行期必需的顶层目录与文件，并清理所有 .map 源码映射文件：
// 1) 避免打包产物附带源码或本机数据/Cookie；
// 2) 避免打包版体积膨胀（release 里的安装包会被二次打包）。
const ALLOWED_TOP_LEVEL = new Set([".next", "node_modules", "public", "package.json", "server.js"]);
let prunedTopLevel = 0;
for (const entry of fs.readdirSync(standalone)) {
  if (!ALLOWED_TOP_LEVEL.has(entry)) {
    fs.rmSync(path.join(standalone, entry), { recursive: true, force: true });
    prunedTopLevel += 1;
  }
}

function pruneSourceMaps(dir) {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, dirent.name);
    if (dirent.isDirectory()) {
      count += pruneSourceMaps(fullPath);
    } else if (dirent.isFile() && dirent.name.endsWith(".map")) {
      fs.rmSync(fullPath, { force: true });
      count += 1;
    }
  }
  return count;
}

const prunedMaps = pruneSourceMaps(path.join(standalone, ".next"));

flattenPnpmNodeModules(path.join(standalone, "node_modules"));

console.log(`[prepare-standalone] 静态资源已复制，已清理 ${prunedTopLevel} 个非运行期顶层条目与 ${prunedMaps} 个 .map 文件`);
