#!/usr/bin/env node
/**
 * Pre-build: Repack patched ASAR, select the compatible Codex CLI, assemble for forge.
 *
 * Flow:
 *   1. Repack _asar/ -> app.asar (with patches applied)
 *   2. Keep the bundled CLI on desktop platforms; replace it for Linux
 *   3. Copy everything to src/ for forge (app.asar + unpacked + resources)
 *
 * For macOS and Windows: keep the bundled CLI so app-server, code-mode host,
 * and local tool runtimes stay protocol-aligned.
 * Linux 从 @cometix/codex 安装 CLI、rg、code-mode host 及沙箱资源。
 *
 * Usage:
 *   node scripts/prepare-src.js --platform mac-arm64
 *   node scripts/prepare-src.js --platform linux-x64
 */
const fs = require("fs");
const path = require("path");
const { execSync, execFileSync } = require("child_process");
const {
  getCodexBinarySource,
  getCometixCodexPackageSpec,
} = require("./codex-binary-policy");
const { resolveUpstreamCodex, installLinuxCodexResources } = require("./codex-resources");
const { assertAsarHasPath, removeDevWebviewLink } = require("./asar-util");

const SRC = path.join(__dirname, "..", "src");
const PROJECT_ROOT = path.join(__dirname, "..");

/**
 * 计算前端构建布局（纯函数，便于回归测试）。
 *
 * 上游 26.1209 的渲染目录解析 `x()`：入口在 `app.asar` 内时按 `.asar` 分支优先用
 * `Resources/webview.asar`，否则回退 `<app 根>/webview`。两条打包链路因此不同：
 * - mac/win 直打包（build-from-upstream.js）：保留 `app.asar/.vite/build/entry`，
 *   所以必须把 `_webview` 重新打包成 `Resources/webview.asar`；
 * - Linux（forge）：`_asar` 被平铺成 `src/`，产物入口是 `app.asar/src/.vite/build/entry`，
 *   `x()` 只能回退到 `app.asar/src/webview`，因此必须把 `_webview/webview` 平铺成 `src/webview`，
 *   且不再需要独立的 `webview.asar`。
 *
 * @param {object} input
 * @param {string} input.platform 平台目录名
 * @param {string} input.sourceDir 平台资源目录（Linux 复用 mac-*）
 * @param {string} input.srcDir 仓库 src 目录（Linux 平铺目标）
 * @param {boolean} input.isLinux 是否 Linux 打包链路
 * @param {(target: string) => boolean} [input.exists] 存在性判断（测试可注入）
 * @returns {{
 *   frontendRoot: string|null,
 *   error: string|null,
 *   webviewAsar: {contentDir: string, asarPath: string}|null,
 *   flatten: {from: string, to: string}|null,
 *   staleWebviewAsar: string|null,
 * }}
 */
function planFrontendLayout({ platform, sourceDir, srcDir, isLinux, exists = fs.existsSync }) {
  const splitRoot = path.join(sourceDir, "_webview", "webview");
  const legacyRoot = path.join(sourceDir, "_asar", "webview");
  const plan = {
    frontendRoot: null,
    error: null,
    webviewAsar: null,
    flatten: null,
    staleWebviewAsar: null,
  };

  if (exists(path.join(splitRoot, "assets"))) plan.frontendRoot = splitRoot;
  else if (exists(path.join(legacyRoot, "assets"))) plan.frontendRoot = legacyRoot;

  if (!plan.frontendRoot) {
    // 前端资源缺失时不能继续打包，否则产物会静默丢掉全部前端补丁。
    plan.error = `${platform}: frontend assets not found`;
    return plan;
  }

  const isSplit = plan.frontendRoot === splitRoot;
  if (isLinux) {
    // Linux 只能走 src/webview 回退；旧布局本身就在 _asar 里，平铺时已带上。
    if (isSplit) plan.flatten = { from: splitRoot, to: path.join(srcDir, "webview") };
    return plan;
  }

  if (isSplit) {
    plan.webviewAsar = {
      contentDir: path.join(sourceDir, "_webview"),
      asarPath: path.join(sourceDir, "webview.asar"),
    };
  } else {
    // 旧布局没有独立 asar；历史残留会让 x() 优先加载陈旧前端，必须删除。
    plan.staleWebviewAsar = path.join(sourceDir, "webview.asar");
  }
  return plan;
}

// start-dev 会在 `_asar/webview` 建指向 `_webview/webview` 的链接（实现在 asar-util.js），
// 打包前由 removeDevWebviewLink 删除，避免把该链接打进 app.asar。

const TARGET_TRIPLE_MAP = {
  "mac-arm64": "aarch64-apple-darwin",
  "mac-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "win": "x86_64-pc-windows-msvc",
};

// macOS-only resources to strip for Linux
const MACOS_STRIP = new Set([
  "codex_chronicle", "node", "node_repl",
  "electron.icns", "Assets.car",
  "codexTemplate.png", "codexTemplate@2x.png",
]);
const MACOS_STRIP_DIRS = new Set(["native"]);

function asarCliPath() {
  return path.join(PROJECT_ROOT, "node_modules", "@electron", "asar", "bin", "asar.mjs");
}

function packAsar(asarDir, asarPath, extraArgs = []) {
  execFileSync(process.execPath, [asarCliPath(), "pack", asarDir, asarPath, ...extraArgs], {
    stdio: "pipe",
  });
}

function toPosixPath(p) {
  return p.split(path.sep).join("/");
}

function normalizeMainPath(mainPath) {
  return String(mainPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/^src\//, "");
}

function resolveUpstreamMain(asarContentDir) {
  const pkgPath = path.join(asarContentDir, "package.json");
  let declaredMain = "";
  try {
    declaredMain = JSON.parse(fs.readFileSync(pkgPath, "utf-8")).main || "";
  } catch {}

  const candidates = [
    normalizeMainPath(declaredMain),
    ".vite/build/bootstrap.js",
  ].filter(Boolean);

  const buildDir = path.join(asarContentDir, ".vite", "build");
  if (fs.existsSync(buildDir)) {
    for (const name of ["main.js", ...fs.readdirSync(buildDir).filter((f) => /^main-.*\.js$/.test(f)).sort()]) {
      candidates.push(`.vite/build/${name}`);
    }
  }

  for (const rel of candidates) {
    if (fs.existsSync(path.join(asarContentDir, rel))) return rel;
  }

  return normalizeMainPath(declaredMain) || ".vite/build/bootstrap.js";
}

function copyRecursive(src, dest, skipFiles, skipDirs) {
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipDirs?.has(e.name)) continue;
    if (skipFiles?.has(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) { count += copyRecursive(s, d, skipFiles, skipDirs); }
    else if (e.isSymbolicLink()) { /* skip */ }
    else { fs.copyFileSync(s, d); count++; }
  }
  return count;
}

/**
 * Ensure the @cometix/codex platform package is extracted to a temp dir.
 * Returns the vendor root path (e.g. .../vendor/{triple}/) or null.
 * Caches the result so npm pack runs at most once per build.
 */
let _vendorRootCache = null;
function ensureVendorExtracted(platform) {
  if (_vendorRootCache !== undefined && _vendorRootCache !== null) return _vendorRootCache;

  const triple = TARGET_TRIPLE_MAP[platform];
  if (!triple) return null;

  const PLAT_PKG = {
    "linux-x64": "codex-linux-x64", "linux-arm64": "codex-linux-arm64",
    "mac-arm64": "codex-darwin-arm64", "mac-x64": "codex-darwin-x64", "win": "codex-win32-x64",
  };

  // 1. Try node_modules (platform-specific package)
  const pkg = PLAT_PKG[platform];
  if (pkg) {
    const p = path.join(PROJECT_ROOT, "node_modules", "@cometix", pkg, "vendor", triple);
    if (fs.existsSync(p)) { _vendorRootCache = p; return p; }
  }
  // 2. Try old-style vendor
  const oldPath = path.join(PROJECT_ROOT, "node_modules", "@cometix", "codex", "vendor", triple);
  if (fs.existsSync(oldPath)) { _vendorRootCache = oldPath; return oldPath; }

  // 3. npm pack platform package
  let spec;
  try {
    const distTags = JSON.parse(
      execSync("npm view @cometix/codex dist-tags --json", {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    spec = getCometixCodexPackageSpec(platform, distTags);
  } catch (error) {
    console.log(`   [!] unable to resolve @cometix/codex package: ${error.message}`);
    return null;
  }

  console.log(`   [vendor] fetching ${spec} via npm pack...`);
  const tmpDir = path.join(require("os").tmpdir(), "cometix-codex-pack");
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    const tgzName = execSync(`npm pack ${spec} --pack-destination "${tmpDir}"`, {
      cwd: tmpDir, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"],
    }).trim().split("\n").pop();

    const extractDir = path.join(tmpDir, "extracted");
    if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });
    execSync(`tar xzf "${path.join(tmpDir, tgzName)}" -C "${extractDir}"`, { stdio: "pipe" });

    const vendorRoot = path.join(extractDir, "package", "vendor", triple);
    if (fs.existsSync(vendorRoot)) { _vendorRootCache = vendorRoot; return vendorRoot; }
  } catch (e) {
    console.log(`   [!] npm pack failed: ${e.message}`);
  }

  return null;
}

function main() {
  const args = process.argv.slice(2);
  const platIdx = args.indexOf("--platform");
  const platform = platIdx !== -1 ? args[platIdx + 1] : null;
  const isCheck = args.includes("--check");

  const VALID = ["mac-arm64", "mac-x64", "win", "linux-x64", "linux-arm64"];
  if (!platform || !VALID.includes(platform)) {
    console.error(`[x] Usage: prepare-src.js --platform <${VALID.join("|")}> [--check]`);
    process.exit(1);
  }

  const isLinux = platform.startsWith("linux");
  const sourceDir = isLinux
    ? path.join(SRC, platform === "linux-arm64" ? "mac-arm64" : "mac-x64")
    : path.join(SRC, platform);

  if (!fs.existsSync(sourceDir)) {
    console.error(`[x] Source not found: ${path.relative(PROJECT_ROOT, sourceDir)}/`);
    process.exit(1);
  }

  const asarContentDir = path.join(sourceDir, "_asar");
  if (!fs.existsSync(asarContentDir)) {
    console.error(`[x] _asar/ not found in ${path.relative(PROJECT_ROOT, sourceDir)}/`);
    process.exit(1);
  }
  const upstreamMain = resolveUpstreamMain(asarContentDir);
  const packagedMain = `src/${upstreamMain}`;
  const frontendPlan = planFrontendLayout({ platform, sourceDir, srcDir: SRC, isLinux });
  if (frontendPlan.error) {
    console.error(`[x] ${frontendPlan.error}`);
    process.exit(1);
  }

  console.log(`-- prepare-src: ${platform}`);
  console.log(`   source: ${path.relative(PROJECT_ROOT, sourceDir)}/`);
  console.log(`   main: ${packagedMain}`);
  console.log(`   frontend: ${path.relative(PROJECT_ROOT, frontendPlan.frontendRoot)}/`);
  if (frontendPlan.flatten) {
    console.log(
      `   [frontend] ${path.relative(PROJECT_ROOT, frontendPlan.flatten.from)}/ -> ` +
        `${path.relative(PROJECT_ROOT, frontendPlan.flatten.to)}/（Linux forge 回退目录）`,
    );
  }
  if (frontendPlan.webviewAsar) {
    console.log("   [frontend] _webview/ -> webview.asar（Resources 独立前端）");
  }

  if (isCheck) {
    // 干跑：只打印布局计划，不打包也不清理（417MB 的 webview.asar 不必真写）。
    console.log(
      frontendPlan.webviewAsar
        ? `   [check] ${platform}: _webview -> webview.asar（Resources 独立前端）`
        : `   [check] ${platform}: ${frontendPlan.flatten
            ? "_webview/webview -> src/webview（Linux 平铺，无 webview.asar）"
            : "旧布局：前端留在 app.asar，无 webview.asar"}`,
    );
    return;
  }

  if (frontendPlan.staleWebviewAsar && fs.existsSync(frontendPlan.staleWebviewAsar)) {
    fs.rmSync(frontendPlan.staleWebviewAsar, { force: true });
    console.log("   [clean] removed stale webview.asar（上游前端仍在 app.asar 内）");
  }

  // 1. Repack _asar/ -> app.asar
  const repackedAsar = path.join(sourceDir, "app.asar");
  // dev 启动脚本会在 _asar/webview 建链接，不能被打进 app.asar。
  if (removeDevWebviewLink(path.join(asarContentDir, "webview"))) {
    console.log("   [clean] removed dev webview link from _asar/");
  }
  console.log("   [repack] _asar/ -> app.asar");
  const asarPackArgs = isLinux
    ? []
    : platform === "win"
      ? ["--unpack-dir", "{node_modules/better-sqlite3,node_modules/node-pty,node_modules/@worklouder}"]
      : [
          "--unpack-dir", "{node_modules/better-sqlite3,node_modules/node-pty}",
          "--unpack", "{**/*.node,**/node-pty/build/Release/*.exe}",
        ];
  packAsar(asarContentDir, repackedAsar, asarPackArgs);
  const asarSize = (fs.statSync(repackedAsar).size / 1048576).toFixed(1);
  console.log(`   [ok] app.asar: ${asarSize} MB`);

  // 1.1 mac/win：把补丁后的 _webview 重新打包成 Resources/webview.asar（上游 x() 的 .asar 分支）。
  //     Linux 不打这个包，改由步骤 3 把 _webview/webview 平铺成 src/webview。
  if (frontendPlan.webviewAsar) {
    const { contentDir, asarPath } = frontendPlan.webviewAsar;
    const indexHtml = path.join(contentDir, "webview", "index.html");
    if (!fs.existsSync(indexHtml)) {
      console.error(`[x] _webview/webview/index.html not found: ${indexHtml}`);
      process.exit(1);
    }
    console.log("   [repack] _webview/ -> webview.asar");
    packAsar(contentDir, asarPath);
    assertAsarHasPath(asarPath, "webview/index.html");
    assertAsarHasPath(asarPath, "webview/assets");
    const webviewSize = (fs.statSync(asarPath).size / 1048576).toFixed(1);
    console.log(`   [ok] webview.asar: ${webviewSize} MB`);
  }

  // 2. 桌面平台保留同包 CLI；只有 Linux 需要替换为可执行的原生二进制。
  const isWin = platform === "win";
  const codexBinName = isWin ? "codex.exe" : "codex";
  const binarySource = getCodexBinarySource(platform);
  if (binarySource === "upstream") {
    const upstreamCodex = resolveUpstreamCodex(platform, sourceDir, codexBinName);
    console.log(`   [codex] keeping upstream ${path.relative(sourceDir, upstreamCodex)}`);
  } else {
    const vendorRoot = ensureVendorExtracted(platform);
    if (!vendorRoot) throw new Error(`@cometix/codex vendor not found for ${platform}`);
    const installed = installLinuxCodexResources(vendorRoot, sourceDir);
    console.log(`   [codex] installed Linux resources: ${installed.join(", ")}`);
  }

  // 3. For Linux: copy _asar/ content to flat src/ (forge packs ASAR from src/)
  //    Skip node_modules/ — upstream has macOS .node binaries.
  //    Native modules are rebuilt by electron-rebuild and synced separately.
  //    前端：Linux 产物入口在 app.asar/src/.vite/build，x() 只能回退 src/webview，
  //    因此把 _webview/webview 平铺进来，不再产出 webview.asar。
  if (isLinux) {
    // Clear flat src/ dirs
    for (const d of [".vite", "webview", "skills", "native-menu-locales", "node_modules"]) {
      const p = path.join(SRC, d);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true });
    }
    for (const f of fs.readdirSync(SRC)) {
      const p = path.join(SRC, f);
      if (fs.statSync(p).isFile()) fs.unlinkSync(p);
    }
    const skipDirs = new Set(["node_modules"]);
    const count = copyRecursive(asarContentDir, SRC, null, skipDirs);
    console.log(`   [linux] _asar/ -> src/ (${count} files, skipped node_modules/)`);

    if (frontendPlan.flatten) {
      const flattened = copyRecursive(frontendPlan.flatten.from, frontendPlan.flatten.to);
      console.log(`   [linux] _webview/webview -> src/webview (${flattened} files)`);
      if (!fs.existsSync(path.join(frontendPlan.flatten.to, "index.html"))) {
        console.error("[x] src/webview/index.html missing after Linux assembly");
        process.exit(1);
      }
    }

    const copiedMain = path.join(SRC, upstreamMain);
    if (!fs.existsSync(copiedMain)) {
      console.error(`[x] Main entry not found after Linux assembly: ${toPosixPath(path.relative(PROJECT_ROOT, copiedMain))}`);
      process.exit(1);
    }
  }

  // 4. Sync version to root package.json
  const upstreamPkg = path.join(asarContentDir, "package.json");
  if (fs.existsSync(upstreamPkg)) {
    const upstream = JSON.parse(fs.readFileSync(upstreamPkg, "utf-8"));
    const rootPkgPath = path.join(PROJECT_ROOT, "package.json");
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf-8"));
    const oldVer = rootPkg.version;
    rootPkg.version = upstream.version || rootPkg.version;
    rootPkg.main = packagedMain;
    for (const key of [
      "codexBuildNumber", "codexBuildFlavor",
      "codexSparkleFeedUrl", "codexSparklePublicKey",
      "codexWindowsUpdateUrl", "codexWindowsPackageIdentity",
      "codexWindowsPackagePublisher",
    ]) {
      if (upstream[key]) rootPkg[key] = upstream[key];
    }
    fs.writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + "\n");
    console.log(`   version: ${oldVer} -> ${rootPkg.version}`);
  }

  // For mac/win: create stub main entry so forge validation passes.
  // The real code is in app.asar which we copy in packageAfterCopy.
  if (!isLinux) {
    const stubPath = path.join(SRC, upstreamMain);
    const stubDir = path.dirname(stubPath);
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(stubPath, "// stub - real code in app.asar\n");
    // Also need package.json in src/ for forge
    const asarPkg = path.join(asarContentDir, "package.json");
    if (fs.existsSync(asarPkg)) {
      fs.copyFileSync(asarPkg, path.join(SRC, "package.json"));
    }
  }

  // Write build mode marker for forge.config.js
  const marker = path.join(SRC, ".build-mode");
  fs.writeFileSync(marker, isLinux ? "linux" : "upstream-asar");
  console.log(`   [mode] ${isLinux ? "linux (forge packs ASAR)" : "upstream-asar (pre-built)"}`);

  console.log(`   [ok] src/ ready for ${platform} build`);
}

if (require.main === module) main();

module.exports = {
  planFrontendLayout,
};
