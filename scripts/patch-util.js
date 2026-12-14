/**
 * Shared utilities for patch scripts.
 * Provides multi-platform bundle location and common helpers.
 */
const fs = require("fs");
const path = require("path");

const SRC_DIR = path.join(__dirname, "..", "src");
const PROJECT_ROOT = path.join(__dirname, "..");

const PLATFORMS = ["mac-arm64", "mac-x64", "win"];

/**
 * 解析前端资源根目录（其下为 assets/、locales/ 等）。
 * 26.1209 起上游把前端从 app.asar 拆到 Resources/webview.asar，
 * sync-upstream 解包到 `_webview/webview/`；旧版本仍在 `_asar/webview/`。
 * 只有真正含 assets 的候选才算命中，避免空壳目录被误认。
 * @param {string} srcDir src 根目录（测试可用独立目录）
 * @param {string} platform 平台目录名
 * @returns {string|null} 前端根目录，未找到返回 null
 */
function resolveWebviewRoot(srcDir, platform) {
  const candidates = [
    path.join(srcDir, platform, "_webview", "webview"),
    path.join(srcDir, platform, "_asar", "webview"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "assets"))) return candidate;
  }
  return null;
}

/**
 * 前端 assets 目录。
 * @param {string} srcDir src 根目录
 * @param {string} platform 平台目录名
 * @returns {string|null} assets 目录，未找到返回 null
 */
function webviewAssetsDir(srcDir, platform) {
  const root = resolveWebviewRoot(srcDir, platform);
  return root ? path.join(root, "assets") : null;
}

/**
 * 解析要处理的前端平台，前端资源缺失时抛错而不是静默跳过。
 * 显式指定平台时该平台缺失即失败；未指定时枚举 src/ 下已同步的平台目录，
 * 其中完全没有前端目录的同样视为上游结构漂移。
 * @param {string} [platform] 显式平台
 * @param {string} [srcDir] src 根目录
 * @returns {string[]} 可处理的前端平台
 */
function resolveFrontendPlatforms(platform, srcDir = SRC_DIR) {
  if (platform) {
    if (!webviewAssetsDir(srcDir, platform)) {
      throw new Error(`${platform}: frontend assets not found`);
    }
    return [platform];
  }

  const available = [];
  const missing = [];
  // 以平台目录存在为门槛：只有 _webview（或未来新布局）也能被发现并显式判错。
  for (const name of PLATFORMS) {
    if (!fs.existsSync(path.join(srcDir, name))) continue;
    (webviewAssetsDir(srcDir, name) ? available : missing).push(name);
  }
  if (missing.length > 0) {
    throw new Error(`${missing.join(", ")}: frontend assets not found`);
  }
  if (available.length === 0) {
    throw new Error("frontend assets not found（src/ 下没有已同步的平台目录）");
  }
  return available;
}

/**
 * 统一 CLI 入口：补丁错误输出 `[x]` 并以退出码 1 结束，避免静默成功。
 * @param {() => void} main 补丁入口
 */
function runCli(main) {
  try {
    main();
  } catch (error) {
    console.error(`  [x] ${error.message}`);
    process.exitCode = 1;
  }
}

/** 递归枚举前端 JavaScript，兼容 Rspack 的 assets/async 分片；不跟随符号链接。 */
function listJavaScriptFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  function visit(relative) {
    for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile() && entry.name.endsWith(".js")) files.push(name);
    }
  }
  visit("");
  return files.sort();
}

/**
 * Locate bundles matching a filename pattern across platform directories.
 *
 * @param {object} opts
 * @param {"build"|"assets"} opts.dir - Subdirectory type:
 *   "build"  -> src/{plat}/.vite/build/（解包后的 app.asar）
 *   "assets" -> src/{plat}/ 下的前端 assets（26.1209 拆分布局自动识别）
 * @param {RegExp} opts.pattern - Filename regex (e.g. /^index-.*\.js$/)
 * @param {string} [opts.platform] - Restrict to a single platform
 * @param {string} [opts.srcDir] - src 根目录（回归测试可用独立目录）
 * @returns {Array<{platform: string, path: string}>}
 */
function locateBundles({ dir, pattern, platform, srcDir = SRC_DIR }) {
  const dirMap = {
    build: (plat) => path.join(srcDir, plat, "_asar", ".vite", "build"),
    assets: (plat) => webviewAssetsDir(srcDir, plat),
  };

  // Legacy fallback paths (flat src/ without _asar subdirs)
  const legacyMap = {
    build: path.join(srcDir, ".vite", "build"),
    assets: path.join(srcDir, "webview", "assets"),
  };

  const getDir = dirMap[dir];
  if (!getDir) throw new Error(`Unknown dir type: ${dir}`);

  const platforms = platform
    ? [platform]
    : PLATFORMS.filter((p) => {
        const directory = getDir(p);
        return Boolean(directory) && fs.existsSync(directory);
      });

  // Legacy fallback
  if (platforms.length === 0) {
    const fallback = legacyMap[dir];
    if (fallback && fs.existsSync(fallback)) {
      const files = fs.readdirSync(fallback).filter((f) => pattern.test(f));
      if (files.length > 0) {
        // For build dir, prefer hashed file over plain
        const target =
          files.length > 1 ? files.find((f) => f !== "main.js") || files[0] : files[0];
        return [{ platform: "legacy", path: path.join(fallback, target) }];
      }
    }
    return [];
  }

  const results = [];
  for (const plat of platforms) {
    const d = getDir(plat);
    if (!d || !fs.existsSync(d)) continue;

    const files = fs.readdirSync(d).filter((f) => pattern.test(f));
    if (files.length === 0) {
      console.warn(`  [!] ${plat}: no match for ${pattern}`);
      continue;
    }

    // For build dir with multiple matches, prefer hashed variant
    const target =
      files.length > 1 ? files.find((f) => f !== "main.js") || files[0] : files[0];

    results.push({ platform: plat, path: path.join(d, target) });
  }

  return results;
}

/**
 * Return path relative to project root.
 */
function relPath(absPath) {
  return path.relative(PROJECT_ROOT, absPath);
}

/**
 * 按内容查找全部主进程 chunk，兼容上游拆包及文件名变化。
 * 每个请求平台必须有目标；不能让某个平台的命中掩盖另一个平台的遗漏。
 * srcDir 允许回归测试使用独立目录，不接触本地已生成资源。
 */
function locateBuildTargets({ platform, test, label, srcDir = SRC_DIR }) {
  const buildDir = (name) => path.join(srcDir, name, "_asar", ".vite", "build");
  const platforms = platform
    ? [platform]
    : ["mac-arm64", "mac-x64", "win"].filter((name) => fs.existsSync(buildDir(name)));
  if (platforms.length === 0) throw new Error(`${label}: no generated platform sources found`);

  const targets = [];
  for (const current of platforms) {
    const directory = buildDir(current);
    if (!fs.existsSync(directory)) throw new Error(`${label}: build directory missing for ${current}`);
    const matches = fs.readdirSync(directory)
      .filter((name) => name.endsWith(".js"))
      .sort()
      .map((name) => ({ platform: current, path: path.join(directory, name) }))
      .filter((bundle) => test(fs.readFileSync(bundle.path, "utf8"), bundle.path));
    if (matches.length === 0) throw new Error(`${label}: no matching build chunks for ${current}`);
    targets.push(...matches);
  }
  return targets;
}

module.exports = {
  locateBundles,
  locateBuildTargets,
  listJavaScriptFiles,
  relPath,
  resolveWebviewRoot,
  resolveFrontendPlatforms,
  runCli,
  webviewAssetsDir,
  SRC_DIR,
  PROJECT_ROOT,
};
