#!/usr/bin/env node
/**
 * build-from-upstream.js — Patch upstream Codex and repackage
 *
 * For macOS and Windows: no forge needed.
 * Takes the upstream app, patches ASAR in-place, and outputs distributable.
 * macOS and Windows keep the upstream Codex CLI so the app-server protocol stays
 * aligned with the bundled code-mode host and local tool runtimes.
 *
 * Usage:
 *   node scripts/build-from-upstream.js --platform mac-arm64
 *   node scripts/build-from-upstream.js --platform mac-x64
 *   node scripts/build-from-upstream.js --platform win
 */
const fs = require("fs");
const path = require("path");
const { execSync, execFileSync } = require("child_process");
const { getCodexBinarySource } = require("./codex-binary-policy");
const { resolveUpstreamCodex } = require("./codex-resources");
const { validateWindowsPackage } = require("./sync-upstream");
const { assertAsarHasPath, removeDevWebviewLink } = require("./asar-util");
const { assertMatchingWindowsRuntime } = require("./windows-runtime-compatibility");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
// CODEX_OUT_DIR 用于输出目录被其他进程锁定时（如 IDE 缓存 asar 句柄）换新目录构建
const OUT_DIR = process.env.CODEX_OUT_DIR
  ? path.resolve(PROJECT_ROOT, process.env.CODEX_OUT_DIR)
  : path.join(PROJECT_ROOT, "out");

// ─── Helpers ────────────────────────────────────────────────────

function clearDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
}

function copyRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) { count += copyRecursive(s, d); }
    else if (e.isSymbolicLink()) {
      const target = fs.readlinkSync(s);
      try { fs.symlinkSync(target, d); } catch {}
      count++;
    } else {
      fs.copyFileSync(s, d);
      count++;
    }
  }
  return count;
}

function findPath(dir, predicate) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (predicate(e, full)) return full;
    if (e.isDirectory()) {
      const found = findPath(full, predicate);
      if (found) return found;
    }
  }
  return null;
}

function findAppAncestor(startPath, boundaryDir) {
  const boundary = path.resolve(boundaryDir);
  let current = path.resolve(startPath);
  while (current.startsWith(boundary)) {
    if (path.basename(current).toLowerCase().endsWith(".app")) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function findMacAppBundle(extractDir) {
  // 上游安装包偶尔会调整 bundle 名称，不能只匹配 Codex.app。
  const codexApp = findPath(extractDir, (e) => e.isDirectory() && e.name === "Codex.app");
  if (codexApp) return codexApp;

  const anyApp = findPath(extractDir, (e) => e.isDirectory() && e.name.toLowerCase().endsWith(".app"));
  if (anyApp) return anyApp;

  const asarPath = findPath(extractDir, (e) => e.isFile() && e.name === "app.asar");
  return asarPath ? findAppAncestor(path.dirname(asarPath), extractDir) : null;
}

function clearExistingAsarUnpacked(asarPath) {
  const unpackedPath = `${asarPath}.unpacked`;
  if (fs.existsSync(unpackedPath)) {
    fs.rmSync(unpackedPath, { recursive: true, force: true });
  }
}

/**
 * plugins 与 cua_node 位于 app.asar 外，补丁脚本修改的是 src/<platform>
 * 中的规范副本。上游直打包流程先复制安装包缓存，因此必须再覆盖这两个目录，
 * 否则外部运行时补丁不会进入最终产物。
 */
function overlayPatchedExternalResources(platformDir, resourcesDir) {
  const resourceNames = ["plugins", "cua_node"];
  let copied = 0;

  for (const name of resourceNames) {
    const source = path.join(platformDir, name);
    if (!fs.existsSync(source)) continue;
    const destination = path.join(resourcesDir, name);
    copied += copyRecursive(source, destination);
  }

  console.log(`   [overlay] patched external resources (${copied} files)`);
  return copied;
}

function isOwlRuntime(appDir) {
  return (
    fs.existsSync(path.join(appDir, "owl-shell-runtime.json")) &&
    fs.existsSync(path.join(appDir, "resources", "owl-electron-app.json"))
  );
}

function assertWindowsPortableRuntime(asarDir) {
  const manifestPath = path.join(asarDir, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.codexWindowsAppContainedCore === "1") {
    throw new Error(
      "Windows portable build still requires an MSIX package identity. Run patch-all.js win first.",
    );
  }
  return manifest;
}

function ensureWindowsPortableLauncher(appDir) {
  if (!isOwlRuntime(appDir)) return null;

  const runtimePath = path.join(appDir, "ChatGPT.exe");
  const launcherPath = path.join(appDir, "Codex.exe");
  if (!fs.existsSync(runtimePath)) {
    throw new Error("Windows Owl runtime executable not found: ChatGPT.exe");
  }

  // MSIX 中的 Codex.exe 是依赖程序包身份的存根；便携包需直接启动 Owl runtime。
  fs.copyFileSync(runtimePath, launcherPath);
  console.log("   [launcher] Codex.exe -> portable Owl runtime");
  return launcherPath;
}

function asarCliPath() {
  return path.join(PROJECT_ROOT, "node_modules", "@electron", "asar", "bin", "asar.mjs");
}

function packAsar(asarDir, asarPath, extraArgs = []) {
  execFileSync(process.execPath, [asarCliPath(), "pack", asarDir, asarPath, ...extraArgs], {
    stdio: "pipe",
  });
}

function isRetryableHdiutilError(error) {
  const output = [error?.message, error?.stdout, error?.stderr]
    .filter(Boolean)
    .map(String)
    .join("\n");
  return /resource (?:temporarily unavailable|busy)/i.test(output);
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function createDmg(sourceDir, dmgPath, options = {}) {
  const {
    attempts = 3,
    retryDelayMs = 5000,
    run = execFileSync,
    wait = sleepSync,
    log = console.log,
  } = options;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      run("hdiutil", [
        "create",
        "-volname", "Codex",
        "-srcfolder", sourceDir,
        "-ov",
        "-format", "UDZO",
        dmgPath,
      ], { stdio: "pipe" });
      return;
    } catch (error) {
      if (attempt === attempts || !isRetryableHdiutilError(error)) throw error;

      // hdiutil 偶尔会留下不完整镜像，重试前必须清理。
      fs.rmSync(dmgPath, { force: true });
      const delay = retryDelayMs * attempt;
      log(`   [retry ${attempt}/${attempts - 1}] hdiutil resource busy; retrying in ${delay}ms`);
      wait(delay);
    }
  }
}

// ─── macOS build ────────────────────────────────────────────────

function buildMac(platform) {
  const platformDir = path.join(SRC_DIR, platform);
  const asarDir = path.join(platformDir, "_asar");

  if (!fs.existsSync(asarDir)) {
    console.error(`[x] ${platform}/_asar/ not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // 1. Find the .app in the ZIP extract cache
  const tempDir = path.join(require("os").tmpdir(), "codex-sync");
  const variant = platform === "mac-arm64" ? "arm64" : "x64";
  const extractDir = path.join(tempDir, `${variant}-extract`);

  const appPath = fs.existsSync(extractDir) ? findMacAppBundle(extractDir) : null;

  if (!appPath) {
    const asarPath = fs.existsSync(extractDir)
      ? findPath(extractDir, (e) => e.isFile() && e.name === "app.asar")
      : null;
    console.error(`[x] macOS .app bundle not found in cache${asarPath ? ` (app.asar at ${asarPath})` : ""}. Run sync-upstream first.`);
    process.exit(1);
  }

  console.log(`   [source] ${appPath}`);

  // 2. Copy .app to output (ditto preserves symlinks + resource forks)
  const outAppDir = path.join(OUT_DIR, platform);
  clearDir(outAppDir);
  const outApp = path.join(outAppDir, "Codex.app");
  console.log("   [copy] Codex.app -> out/");
  execSync(`ditto "${appPath}" "${outApp}"`);

  const resourcesDir = path.join(outApp, "Contents", "Resources");

  // 外置插件与 CUA 运行时不在 ASAR 内，需显式带入补丁后的规范副本。
  overlayPatchedExternalResources(platformDir, resourcesDir);

  // 3. Repack patched ASAR
  const asarPath = path.join(resourcesDir, "app.asar");
  console.log("   [asar pack] _asar/ -> app.asar");
  clearExistingAsarUnpacked(asarPath);
  // start-dev 的 _asar/webview 链接会被写成 {"link":"<绝对路径>"} 条目，打包前必须清掉。
  if (removeDevWebviewLink(path.join(asarDir, "webview"))) {
    console.log("   [clean] removed dev webview link from _asar/");
  }
  packAsar(asarDir, asarPath, [
    "--unpack-dir", "{node_modules/better-sqlite3,node_modules/node-pty}",
    "--unpack", "{**/*.node,**/node-pty/build/Release/*.exe}",
  ]);

  // 4. 前端拆分 + 完整性哈希：mac 入口在 app.asar 内，x() 优先用同目录 webview.asar，
  //    所以必须用补丁后的 _webview 覆盖上游原件并同步 Info.plist 哈希。
  applyFrontendAndIntegrity({
    target: "mac",
    platformDir,
    resourcesDir,
    appAsarPath: asarPath,
    infoPlistPath: path.join(outApp, "Contents", "Info.plist"),
  });

  // 5. Strip original signature + quarantine
  console.log("   [codesign] removing original signature");
  try { execSync(`codesign --remove-signature "${outApp}"`, { stdio: "pipe" }); } catch {}
  try { execSync(`xattr -rd com.apple.quarantine "${outApp}"`, { stdio: "pipe" }); } catch {}

  // 6. 保留与当前桌面端及 code-mode host 同包发布的 CLI，避免 IPC 协议漂移。
  keepUpstreamCodex(platform, resourcesDir, "codex");

  // 7. Ad-hoc re-sign (prevents "damaged app" Gatekeeper error)
  console.log("   [codesign] ad-hoc signing");
  try {
    execSync(`codesign --sign - --force --deep "${outApp}"`, { stdio: "pipe" });
    console.log("   [ok] ad-hoc signed");
  } catch (e) {
    console.log(`   [!] ad-hoc sign failed: ${e.message}`);
  }

  // 8. Create DMG
  const version = getVersion(asarDir);
  const dmgName = `Codex-${platform}-${version}.dmg`;
  const dmgPath = path.join(OUT_DIR, dmgName);
  console.log(`   [dmg] ${dmgName}`);
  createDmg(outAppDir, dmgPath);
  const sizeMB = (fs.statSync(dmgPath).size / 1048576).toFixed(1);
  console.log(`   [ok] ${dmgPath} (${sizeMB} MB)`);
}

// ─── Windows build ──────────────────────────────────────────────

function buildWin(platform) {
  const platformDir = path.join(SRC_DIR, platform);
  const asarDir = path.join(platformDir, "_asar");

  if (!fs.existsSync(asarDir)) {
    console.error(`[x] win/_asar/ not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // Windows: use the MSIX extract cache
  const tempDir = path.join(require("os").tmpdir(), "codex-sync");
  const extractDir = path.join(tempDir, "win-extract");
  const appDir = path.join(extractDir, "app");

  if (!fs.existsSync(appDir)) {
    console.error(`[x] MSIX extract not found. Run sync-upstream first.`);
    process.exit(1);
  }

  if (isOwlRuntime(appDir)) {
    assertWindowsPortableRuntime(asarDir);
  }

  // 即使绕过同步步骤，也禁止将旧的 ARM64 缓存打包成 x64 产物。
  try {
    const identity = validateWindowsPackage(extractDir, {
      architecture: "x64",
    });
    console.log(`   [verify] MSIX ${identity.architecture}, version ${identity.version}`);
  } catch (e) {
    console.error(`[x] ${e.message}`);
    process.exit(1);
  }

  // Copy app/ to output
  // 在清理输出前校验整套版本，缓存被另一次同步覆盖时明确失败。
  const runtime = assertMatchingWindowsRuntime(platformDir, appDir);
  console.log(`   [verify] paired desktop ${runtime.version} (${runtime.build}), ${runtime.binaries.length} runtime binaries`);
  const outAppDir = path.join(OUT_DIR, "win");
  clearDir(outAppDir);
  const outApp = path.join(outAppDir, "Codex-win32-x64");
  console.log("   [copy] MSIX app/ -> out/");
  copyRecursive(appDir, outApp);

  const resourcesDir = path.join(outApp, "resources");

  // 外置插件与 CUA 运行时不在 ASAR 内，需显式带入补丁后的规范副本。
  overlayPatchedExternalResources(platformDir, resourcesDir);

  // Compute old ASAR header hash (before repack)
  const asarPath = path.join(resourcesDir, "app.asar");
  const oldHash = computeAsarHeaderHash(asarPath);
  console.log(`   [integrity] old hash: ${oldHash.slice(0, 16)}...`);

  // Repack patched ASAR
  console.log("   [asar pack] _asar/ -> app.asar");
  clearExistingAsarUnpacked(asarPath);
  // start-dev 的 _asar/webview 链接会被写成 {"link":"<绝对路径>"} 条目，打包前必须清掉。
  if (removeDevWebviewLink(path.join(asarDir, "webview"))) {
    console.log("   [clean] removed dev webview link from _asar/");
  }
  packAsar(asarDir, asarPath, [
    "--unpack-dir", "{node_modules/better-sqlite3,node_modules/node-pty,node_modules/@worklouder}",
  ]);

  // Compute new hash and patch exe
  const newHash = computeAsarHeaderHash(asarPath);
  console.log(`   [integrity] new hash: ${newHash.slice(0, 16)}...`);

  // 前端拆分 + 完整性哈希：覆盖上游 webview.asar（oldHash 在覆盖前算），再一起更新 exe 里的哈希。
  // Linux 不同：入口在 app.asar/src 下，只能回退 src/webview，由 prepare-src 平铺。
  applyFrontendAndIntegrity({
    target: "win",
    platformDir,
    resourcesDir,
    appAsarPath: asarPath,
    appDir: outApp,
    appHashes: { oldHash, newHash },
  });

  ensureWindowsPortableLauncher(outApp);

  // 保留上游 Windows CLI，使 app-server、code-mode host 与本地工具运行时版本一致。
  keepUpstreamCodex(platform, resourcesDir, "codex.exe");

  // Create ZIP
  const version = getVersion(asarDir);
  const zipName = `Codex-win-x64-${version}.zip`;
  const zipPath = path.join(OUT_DIR, zipName);
  console.log(`   [zip] ${zipName}`);
  createZip(zipPath, outApp);

  const sizeMB = (fs.statSync(zipPath).size / 1048576).toFixed(1);
  console.log(`   [ok] ${zipPath} (${sizeMB} MB)`);
}

// ─── ASAR integrity ─────────────────────────────────────────────

/**
 * 计算 Electron 使用的 ASAR header 哈希。
 * 只读文件头（与整文件读取后切 `16..16+headerSize` 完全等价），
 * 避免把 417MB 的 webview.asar 读进内存。
 * @param {string} asarPath asar 文件路径
 * @returns {string} 十六进制 SHA-256
 */
function computeAsarHeaderHash(asarPath) {
  const crypto = require("crypto");
  // 真实 header 通常只有几 MB；上限用来挡住损坏文件导致的巨量 Buffer.alloc。
  const MAX_HEADER_BYTES = 64 * 1024 * 1024;
  const fd = fs.openSync(asarPath, "r");
  try {
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) < 16) {
      throw new Error(`asar header truncated: ${asarPath}`);
    }
    const headerSize = prefix.readUInt32LE(12);
    if (!Number.isFinite(headerSize) || headerSize <= 0 || headerSize > MAX_HEADER_BYTES) {
      throw new Error(`asar header size invalid (${headerSize}): ${asarPath}`);
    }
    const header = Buffer.alloc(headerSize);
    if (fs.readSync(fd, header, 0, headerSize, 16) < headerSize) {
      throw new Error(`asar header truncated: ${asarPath}`);
    }
    return crypto.createHash("sha256").update(header).digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 用补丁后的 `_webview` 覆盖产物里的 `Resources/webview.asar`。
 *
 * mac/win 直打包的入口在 `app.asar/.vite/build/`，上游 x() 会走 `.asar` 分支并优先
 * 加载同目录的 `webview.asar`；不重打包就会静默丢掉全部前端补丁。
 * （Linux 走 forge：入口在 `app.asar/src/.vite/build/`，只能回退 `src/webview`，
 * 由 prepare-src 平铺，见 prepare-src.js 的 planFrontendLayout。）
 *
 * @param {string} platformDir src/{platform}
 * @param {string} resourcesDir 产物 Resources 目录
 * @param {object} [options]
 * @param {(contentDir: string, asarPath: string) => void} [options.pack] 打包函数（测试可注入）
 * @param {(asarPath: string) => string} [options.computeHash] 哈希函数（测试可注入）
 * @param {(message: string) => void} [options.log]
 * @returns {{asarPath: string, oldHash: string|null, newHash: string}|null} 未拆包时返回 null
 */
function packPatchedWebviewAsar(platformDir, resourcesDir, options = {}) {
  const { pack = packAsar, computeHash = computeAsarHeaderHash, log = console.log } = options;
  const contentDir = path.join(platformDir, "_webview");
  const asarPath = path.join(resourcesDir, "webview.asar");

  if (!fs.existsSync(path.join(contentDir, "webview", "index.html"))) {
    if (fs.existsSync(asarPath)) {
      // 上游已拆包却没有解包结果：继续会把未打补丁的前端打进发布包。
      throw new Error(
        `webview.asar present but ${path.join(contentDir, "webview", "index.html")} is missing; run sync-upstream first`,
      );
    }
    log("   [webview] upstream keeps the frontend inside app.asar; skip webview.asar");
    return null;
  }

  const oldHash = fs.existsSync(asarPath) ? computeHash(asarPath) : null;
  log("   [asar pack] _webview/ -> webview.asar");
  pack(contentDir, asarPath);
  // 空包/结构错位必须立刻失败，否则运行时白屏而构建仍然成功。
  assertAsarHasPath(asarPath, "webview/index.html");
  assertAsarHasPath(asarPath, "webview/assets");
  const newHash = computeHash(asarPath);
  log(`   [integrity] webview.asar hash: ${newHash.slice(0, 16)}...`);
  return { asarPath, oldHash, newHash };
}

/**
 * 计算可执行文件中残留的旧 ASAR 哈希。
 * @param {Array<{name: string, buffer: Buffer}>} executables 运行时可执行文件
 * @param {Array<{name: string, oldHash: string|null, newHash: string}>} replacements 待替换项
 * @returns {string[]} 形如 `ChatGPT.exe:webview.asar` 的残留列表
 */
function findStaleAsarHashes(executables, replacements) {
  const stale = [];
  for (const { name, oldHash, newHash } of replacements) {
    // 新旧一致说明本次没有改动该 asar，旧哈希本就该保留。
    if (!oldHash || oldHash === newHash) continue;
    const needle = Buffer.from(oldHash, "ascii");
    for (const executable of executables) {
      if (executable.buffer.includes(needle)) stale.push(`${executable.name}:${name}`);
    }
  }
  return stale;
}

/**
 * 把多组 ASAR header 哈希写进 Windows 运行时 exe。
 * 新版 Owl 把哈希嵌在 ChatGPT.exe，旧版运行时在 Codex.exe；按实际嵌入内容逐组替换，
 * 替换后自检不得残留任何旧哈希（残留会让运行时完整性校验失败）。
 * @param {string} appDir 产物 app 目录
 * @param {Array<{name: string, oldHash: string|null, newHash: string}>} replacements 待替换项
 * @param {object} [options]
 * @param {(message: string) => void} [options.log]
 * @returns {string|null} 首个被修改的 exe 路径
 */
function patchWindowsAsarIntegrity(appDir, replacements, options = {}) {
  const { log = console.log } = options;
  // 根据实际嵌入内容选择目标，避免仅凭运行时标记作出错误假设。
  const executableNames = isOwlRuntime(appDir)
    ? ["ChatGPT.exe", "Codex.exe"]
    : ["Codex.exe", "ChatGPT.exe"];
  const executables = executableNames
    .map((name) => ({ name, path: path.join(appDir, name) }))
    .filter((entry) => fs.existsSync(entry.path));

  if (executables.length === 0) {
    log("   [!] no Windows runtime executable found for ASAR integrity");
    return null;
  }

  let patchedExe = null;
  for (const { name, oldHash, newHash } of replacements) {
    if (!oldHash || !newHash || oldHash === newHash) continue;
    const oldBytes = Buffer.from(oldHash, "ascii");
    let replaced = 0;

    for (const executable of executables) {
      const buffer = fs.readFileSync(executable.path);
      let offset = buffer.indexOf(oldBytes);
      if (offset < 0) continue;
      while (offset >= 0) {
        Buffer.from(newHash, "ascii").copy(buffer, offset);
        replaced++;
        offset = buffer.indexOf(oldBytes, offset + newHash.length);
      }
      fs.writeFileSync(executable.path, buffer);
      patchedExe ??= executable.path;
      log(`   [integrity] ${name}: patched ${executable.name} (${replaced} site(s))`);
    }

    if (replaced === 0) {
      // 允许继续：旧运行时可能不校验某个 asar 的哈希。
      log(`   [!] ${name}: old hash not embedded in Windows runtime executables`);
    }
  }

  const stale = findStaleAsarHashes(
    executables.map((entry) => ({ name: entry.name, buffer: fs.readFileSync(entry.path) })),
    replacements,
  );
  if (stale.length > 0) {
    throw new Error(`ASAR integrity hashes still embedded: ${stale.join(", ")}`);
  }
  return patchedExe;
}

/**
 * 更新 Info.plist 中指定 asar 条目的哈希与算法；条目不存在时返回 false。
 * @param {string} asarPath asar 文件路径
 * @param {string} infoPlistPath Info.plist 路径
 * @param {string} [asarName] 条目名（app.asar / webview.asar）
 * @param {object} [options]
 * @param {(...args: unknown[]) => unknown} [options.run] 命令执行函数（测试可注入）
 * @param {(asarPath: string) => string} [options.computeHash] 哈希函数（测试可注入）
 * @param {(message: string) => void} [options.log]
 * @returns {boolean} 是否更新了该条目
 */
function updateAsarIntegrity(asarPath, infoPlistPath, asarName = "app.asar", options = {}) {
  const { run = execFileSync, computeHash = computeAsarHeaderHash, log = console.log } = options;
  // plutil 的 key path 需要转义条目名里的点。
  const keyPath = `ElectronAsarIntegrity.Resources/${asarName.replace(/\./g, "\\.")}`;
  const newHash = computeHash(asarPath);

  if (!hasPlistEntry(infoPlistPath, keyPath, run)) {
    log(`   [i] ElectronAsarIntegrity has no ${asarName} entry; skip`);
    return false;
  }

  run("plutil", ["-replace", `${keyPath}.hash`, "-string", newHash, infoPlistPath], { stdio: "pipe" });
  run("plutil", ["-replace", `${keyPath}.algorithm`, "-string", "SHA256", infoPlistPath], { stdio: "pipe" });
  log(`   [integrity] ${asarName} hash updated: ${newHash.slice(0, 16)}...`);
  return true;
}

/** 判断 plist 里是否存在指定 key path（用 plutil -extract 探测）。 */
function hasPlistEntry(infoPlistPath, keyPath, run = execFileSync) {
  try {
    run("plutil", ["-extract", keyPath, "json", "-o", "-", infoPlistPath], {
      stdio: "pipe",
      encoding: "utf-8",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取 Info.plist 的 ElectronAsarIntegrity 字典。
 * 字典不存在（旧版/未开启完整性校验）时返回 null，由调用方跳过校验。
 * @param {string} infoPlistPath Info.plist 路径
 * @param {object} [options] run 可注入
 * @returns {object|null} 字典（条目名 → {hash, algorithm}），不存在返回 null
 */
function readAsarIntegrityDict(infoPlistPath, options = {}) {
  const { run = execFileSync } = options;
  let stdout;
  try {
    stdout = run(
      "plutil",
      ["-extract", "ElectronAsarIntegrity", "json", "-o", "-", infoPlistPath],
      { stdio: "pipe", encoding: "utf-8" },
    );
  } catch {
    return null;
  }
  try {
    return JSON.parse(String(stdout));
  } catch {
    return null;
  }
}

/**
 * 逐条校验 ElectronAsarIntegrity 里的 `Resources/*.asar` 条目：
 * 重新计算产物中对应 asar 的 header 哈希并比对。
 * 只对「条目存在但文件缺失/哈希不符」失败；字典里没有 asar 条目时返回空数组（无需校验）。
 * @param {object|null} dict plist 字典
 * @param {string} resourcesDir 产物 Resources 目录
 * @param {object} [options]
 * @param {(asarPath: string) => string} [options.computeHash] 哈希函数（测试可注入）
 * @param {(target: string) => boolean} [options.exists] 存在性判断（测试可注入）
 * @returns {string[]} 已校验的条目名；无可校验条目时为空数组
 */
function verifyAsarIntegrityDict(dict, resourcesDir, options = {}) {
  const { computeHash = computeAsarHeaderHash, exists = fs.existsSync } = options;
  const verified = [];
  const problems = [];

  for (const [entry, value] of Object.entries(dict ?? {})) {
    const match = /^Resources\/(.+\.asar)$/.exec(entry);
    if (!match) continue;
    const asarPath = path.join(resourcesDir, match[1]);
    if (!exists(asarPath)) {
      problems.push(`${entry}: file missing`);
      continue;
    }
    const expected = String(value?.hash ?? "").toLowerCase();
    const actual = String(computeHash(asarPath)).toLowerCase();
    if (expected !== actual) {
      problems.push(`${entry}: hash mismatch`);
      continue;
    }
    verified.push(entry);
  }

  if (problems.length > 0) {
    throw new Error(`ASAR integrity verification failed: ${problems.join("; ")}`);
  }
  return verified;
}

/**
 * macOS 完整性自检：dump 整个字典后逐条复算。
 * 字典缺失（未启用完整性校验）时跳过，仅提示。
 * @param {string} infoPlistPath Info.plist 路径
 * @param {string} resourcesDir 产物 Resources 目录
 * @param {object} [options] 透传给 readAsarIntegrityDict / verifyAsarIntegrityDict
 * @returns {string[]} 已校验的条目名
 */
function verifyMacAsarIntegrity(infoPlistPath, resourcesDir, options = {}) {
  const log = options.log ?? console.log;
  const dict = readAsarIntegrityDict(infoPlistPath, options);
  if (dict === null) {
    log("   [i] ElectronAsarIntegrity not present; skip ASAR integrity verification");
    return [];
  }
  const verified = verifyAsarIntegrityDict(dict, resourcesDir, options);
  if (verified.length === 0) {
    log("   [i] ElectronAsarIntegrity has no Resources/*.asar entries; skip verification");
    return [];
  }
  log(`   [integrity] verified ${verified.join(", ")}`);
  return verified;
}

/**
 * 前端拆分 + 完整性哈希的统一处理步骤（mac/win 直打包共用）。
 *
 * - mac：重打包 webview.asar → 更新 Info.plist 的 app/webview 条目 → dump 字典逐条复算；
 * - win：重打包 webview.asar → 把 app/webview 的旧哈希替换成新哈希（webview 的 oldHash
 *   在覆盖前由 packPatchedWebviewAsar 算好）。
 *
 * @param {object} input
 * @param {"mac"|"win"} input.target 打包链路
 * @param {string} input.platformDir src/{platform}
 * @param {string} input.resourcesDir 产物 Resources 目录
 * @param {string} input.appAsarPath 重新打包后的 app.asar
 * @param {string} [input.infoPlistPath] mac：Info.plist 路径
 * @param {string} [input.appDir] win：exe 所在目录
 * @param {{oldHash: string, newHash: string}} [input.appHashes] win：app.asar 的旧/新哈希
 * @param {object} [deps] pack / run / computeHash / log 注入（测试用）
 * @returns {{webview: {asarPath: string, oldHash: string|null, newHash: string}|null}}
 */
function applyFrontendAndIntegrity(input, deps = {}) {
  const {
    pack = packAsar,
    run = execFileSync,
    computeHash = computeAsarHeaderHash,
    log = console.log,
  } = deps;
  const { target, platformDir, resourcesDir, appAsarPath, infoPlistPath, appDir, appHashes } = input;

  // 参数先校验再打包：避免无效输入白写 417MB，也避免深层的 TypeError。
  if (target !== "mac" && target !== "win") {
    throw new Error(`applyFrontendAndIntegrity: unknown target ${target}`);
  }
  if (target === "mac" && (!infoPlistPath || !fs.existsSync(infoPlistPath))) {
    throw new Error("Info.plist not found; cannot update ASAR integrity");
  }
  // win：漏传 appHashes 会让替换被静默跳过、exe 留旧哈希（运行期 FATAL），必须显式失败。
  if (target === "win" && (!appDir || !appHashes?.oldHash || !appHashes?.newHash)) {
    throw new Error("applyFrontendAndIntegrity: win requires appDir and appHashes.oldHash/newHash");
  }

  const webview = packPatchedWebviewAsar(platformDir, resourcesDir, { pack, computeHash, log });

  if (target === "mac") {
    // 没有字典说明该产物不校验完整性（旧版/未开启 fuse），此时无需更新也无需复算。
    if (readAsarIntegrityDict(infoPlistPath, { run }) === null) {
      log("   [i] ElectronAsarIntegrity not present; skip ASAR integrity update");
      return { webview };
    }
    // 有条目要求时 app/webview 都必须更新成功：Electron 的 Archive 在
    // EnableEmbeddedAsarIntegrityValidation 开启却缺少条目时是 LOG(FATAL)，应用直接打不开。
    const appUpdated = updateAsarIntegrity(appAsarPath, infoPlistPath, "app.asar", { run, computeHash, log });
    if (!appUpdated) {
      throw new Error("ElectronAsarIntegrity has no Resources/app.asar entry");
    }
    if (webview) {
      const webviewUpdated = updateAsarIntegrity(webview.asarPath, infoPlistPath, "webview.asar", {
        run,
        computeHash,
        log,
      });
      if (!webviewUpdated) {
        throw new Error("ElectronAsarIntegrity has no Resources/webview.asar entry");
      }
    }
    verifyMacAsarIntegrity(infoPlistPath, resourcesDir, { run, computeHash, log });
    return { webview };
  }

  patchWindowsAsarIntegrity(
    appDir,
    [
      { name: "app.asar", oldHash: appHashes.oldHash, newHash: appHashes.newHash },
      ...(webview
        ? [{ name: "webview.asar", oldHash: webview.oldHash, newHash: webview.newHash }]
        : []),
    ],
    { log },
  );
  return { webview };
}

// ─── Shared ─────────────────────────────────────────────────────

function keepUpstreamCodex(platform, resourcesDir, binName) {
  if (getCodexBinarySource(platform) !== "upstream") {
    throw new Error(`Direct upstream packaging cannot use a replacement CLI for ${platform}`);
  }
  const codexPath = resolveUpstreamCodex(platform, resourcesDir, binName);
  console.log(`   [codex] keeping upstream ${path.relative(resourcesDir, codexPath)}`);
  return codexPath;
}

function createZip(zipPath, cwd) {
  const errors = [];

  for (const bin of ["7zz", "7z"]) {
    try {
      execFileSync(bin, ["a", "-tzip", "-mx=5", zipPath, "."], { cwd, stdio: "pipe" });
      return;
    } catch (e) {
      errors.push(`${bin}: ${e.message}`);
    }
  }

  if (process.platform === "win32") {
    try {
      execFileSync("powershell", [
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-Command",
        "& { param($src, $zip) " +
          "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
          "if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }; " +
          "[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $zip, " +
          "[System.IO.Compression.CompressionLevel]::Optimal, $false) }",
        cwd,
        zipPath,
      ], { stdio: "pipe" });
      return;
    } catch (e) {
      errors.push(`powershell: ${e.message}`);
    }
  }

  for (const [bin, args] of [
    ["zip", ["-r", zipPath, "."]],
    ["tar", ["-a", "-cf", zipPath, "."]],
  ]) {
    try {
      execFileSync(bin, args, { cwd, stdio: "pipe" });
      return;
    } catch (e) {
      errors.push(`${bin}: ${e.message}`);
    }
  }

  throw new Error(`Failed to create ZIP: ${errors.join("; ")}`);
}

function getVersion(asarDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(asarDir, "package.json"), "utf-8"));
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

// ─── Main ───────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const platIdx = args.indexOf("--platform");
  const platform = platIdx !== -1 ? args[platIdx + 1] : null;

  if (!platform || !["mac-arm64", "mac-x64", "win"].includes(platform)) {
    console.error("[x] Usage: build-from-upstream.js --platform <mac-arm64|mac-x64|win>");
    process.exit(1);
  }

  console.log(`\n== Build from upstream: ${platform} ==\n`);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (platform.startsWith("mac")) {
    buildMac(platform);
  } else {
    buildWin(platform);
  }
}

if (require.main === module) main();

module.exports = {
  applyFrontendAndIntegrity,
  assertWindowsPortableRuntime,
  computeAsarHeaderHash,
  createDmg,
  ensureWindowsPortableLauncher,
  findStaleAsarHashes,
  isOwlRuntime,
  isRetryableHdiutilError,
  keepUpstreamCodex,
  overlayPatchedExternalResources,
  packPatchedWebviewAsar,
  patchWindowsAsarIntegrity,
  readAsarIntegrityDict,
  updateAsarIntegrity,
  verifyAsarIntegrityDict,
  verifyMacAsarIntegrity,
};
