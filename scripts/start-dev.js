#!/usr/bin/env node
/**
 * Smart development startup script
 * Automatically detects system architecture and sets correct CLI path
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { removeDevWebviewLink } = require('./asar-util');

// Detect platform and architecture
const platform = process.platform;
const arch = os.arch();

// Map to CLI binary paths
const platformMap = {
  darwin: {
    x64: 'darwin-x64',
    arm64: 'darwin-arm64',
  },
  linux: {
    x64: 'linux-x64',
    arm64: 'linux-arm64',
  },
  win32: {
    x64: 'win32-x64',
  },
};

const binDir = platformMap[platform]?.[arch];
if (!binDir) {
  console.error(`Unsupported platform/arch: ${platform}/${arch}`);
  process.exit(1);
}

const cliName = platform === 'win32' ? 'codex.exe' : 'codex';

// Priority: upstream CLI from src/ > @cometix/codex vendor > resources/bin/
const srcPlatform = platform === 'darwin'
  ? (arch === 'arm64' ? 'mac-arm64' : 'mac-x64')
  : platform === 'win32' ? 'win' : `${platform}-${arch}`;

const candidates = [
  // 1. Upstream CLI (from sync-upstream, matches app version)
  path.join(__dirname, '..', 'src', srcPlatform, cliName),
  // 2. @cometix/codex platform package (0.128+ uses separate packages)
  (() => {
    const pkgMap = {
      'darwin-arm64': 'codex-darwin-arm64',
      'darwin-x64': 'codex-darwin-x64',
      'linux-arm64': 'codex-linux-arm64',
      'linux-x64': 'codex-linux-x64',
      'win32-x64': 'codex-win32-x64',
    };
    const tripleMap = {
      'darwin-arm64': 'aarch64-apple-darwin',
      'darwin-x64': 'x86_64-apple-darwin',
      'linux-arm64': 'aarch64-unknown-linux-musl',
      'linux-x64': 'x86_64-unknown-linux-musl',
      'win32-x64': 'x86_64-pc-windows-msvc',
    };
    const pkg = pkgMap[binDir], triple = tripleMap[binDir];
    if (!pkg || !triple) return null;
    // New structure: @cometix/codex-{platform}/vendor/{triple}/codex/codex
    const newPath = path.join(__dirname, '..', 'node_modules', '@cometix', pkg, 'vendor', triple, 'codex', cliName);
    if (fs.existsSync(newPath)) return newPath;
    // Old structure: @cometix/codex/vendor/{triple}/codex/codex
    const oldPath = path.join(__dirname, '..', 'node_modules', '@cometix', 'codex', 'vendor', triple, 'codex', cliName);
    return fs.existsSync(oldPath) ? oldPath : null;
  })(),
  // 3. Local resources/bin/
  path.join(__dirname, '..', 'resources', 'bin', binDir, cliName),
].filter(Boolean);

const cliPath = candidates.find(p => fs.existsSync(p));

// Verify CLI exists
if (!fs.existsSync(cliPath)) {
  console.error(`CLI not found at: ${cliPath}`);
  console.error('Tried: resources/bin/ and node_modules/@cometix/codex/vendor/');
  process.exit(1);
}

/**
 * 26.1209 起前端被拆到 Resources/webview.asar。dev 模式的 app 根是
 * src/{platform}/_asar，early-bootstrap 的 x() 在非 asar 目录会回退到
 * `_asar/webview`，所以这里建一个指向 `_webview/webview` 的链接（不复制 400MB）。
 *
 * 链接只用于本地开发：prepare-src.js / build-from-upstream.js 打包前会删除它，
 * 不会混进 app.asar。
 *
 * @param {string} srcPlatform 平台目录名，如 mac-arm64
 * @returns {{link: string|null, target: string, created: boolean, reused: boolean, missing: boolean, legacy: boolean}}
 */
function ensureDevWebviewLink(srcPlatform) {
  const platformDir = path.join(__dirname, '..', 'src', srcPlatform);
  const target = path.join(platformDir, '_webview', 'webview');
  const link = path.join(platformDir, '_asar', 'webview');
  const state = { link, target, created: false, reused: false, missing: false, legacy: false };

  let stat = null;
  try { stat = fs.lstatSync(link); } catch {}

  // 旧布局的 src/{platform}/_asar/webview 是真实目录，必须保留。
  if (stat && !stat.isSymbolicLink()) { state.legacy = true; return state; }

  const targetReady = fs.existsSync(path.join(target, 'index.html'));
  if (!targetReady) {
    // 悬空链接（_webview 被删）会让 Electron 起空窗口：先清掉再当缺失处理。
    if (stat) removeDevWebviewLink(link);
    state.missing = true;
    return state;
  }

  if (stat) {
    const current = fs.readlinkSync(link);
    if (path.resolve(current) === path.resolve(target)) { state.reused = true; return state; }
    removeDevWebviewLink(link);
  }

  // _asar 可能还没同步过，先补目录再建链接。
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  state.created = true;
  return state;
}

const webview = ensureDevWebviewLink(srcPlatform);
const relative = (p) => path.relative(path.join(__dirname, '..'), p);

// Resolve app entry: prefer platform-specific _asar/ (has its own package.json)
const appRoot = path.join(__dirname, '..', 'src', srcPlatform, '_asar');
const appEntry = fs.existsSync(appRoot) ? appRoot : path.join(__dirname, '..');

console.log(`[start-dev] Platform: ${platform}, Arch: ${arch}`);
console.log(`[start-dev] CLI Path: ${cliPath}`);
console.log(`[start-dev] App Root: ${appEntry}`);
if (webview.missing) {
  console.warn(`[start-dev] [!] no frontend in ${relative(webview.target)}; run npm run sync first`);
} else if (webview.created) {
  console.log(`[start-dev] Webview: ${relative(webview.link)} -> ${relative(webview.target)} (${process.platform === 'win32' ? 'junction' : 'symlink'})`);
} else if (webview.legacy) {
  console.log(`[start-dev] Webview: ${relative(webview.link)} (upstream layout)`);
} else {
  console.log(`[start-dev] Webview: ${relative(webview.link)} (reused)`);
}

// Launch Electron with CLI path
const electronBin = require('electron');
const child = spawn(electronBin, [appEntry], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
  env: {
    ...process.env,
    CODEX_CLI_PATH: cliPath,
    BUILD_FLAVOR: process.env.BUILD_FLAVOR || 'dev',
    ELECTRON_RENDERER_URL: process.env.ELECTRON_RENDERER_URL || 'app://-/index.html',
    CODEX_ELECTRON_RESOURCES_PATH: path.join(__dirname, '..', 'src', srcPlatform),
    CODEX_ELECTRON_BUNDLED_PLUGINS_RESOURCES_PATH: path.join(__dirname, '..', 'src', srcPlatform),
    CODEX_NODE_REPL_PATH: path.join(__dirname, '..', 'src', srcPlatform, 'node_repl'),
    CODEX_BROWSER_USE_NODE_PATH: path.join(__dirname, '..', 'src', srcPlatform, 'node'),
  },
});

child.on('close', (code) => {
  process.exit(code);
});
