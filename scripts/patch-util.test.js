const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { locateBuildTargets, locateBundles, listJavaScriptFiles, resolveFrontendPlatforms, resolveWebviewRoot, runCli, webviewAssetsDir } = require("./patch-util");

test("前端分片枚举包含 async 嵌套目录且排除非 JavaScript 文件", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assets-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of ["app-initial-old.js", "async/1561.abcd.js", "async/nested/72.ef.js", "async/1561.abcd.js.map", "icon.svg"]) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "fixture");
  }
  assert.deepEqual(listJavaScriptFiles(directory).map((file) => file.split(path.sep).join("/")),
    ["app-initial-old.js", "async/1561.abcd.js", "async/nested/72.ef.js"]);
  assert.deepEqual(listJavaScriptFiles(path.join(directory, "missing")), []);
});

test("按内容发现所有拆分 chunk，不依赖 main 文件名且逐平台校验", (t) => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-chunks-"));
  t.after(() => fs.rmSync(srcDir, { recursive: true, force: true }));
  const write = (platform, name, source) => {
    const file = path.join(srcDir, platform, "_asar", ".vite", "build", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  };
  const options = { srcDir, label: "保护补丁", test: (source) => source.includes("target") };
  assert.throws(() => locateBuildTargets(options), /no generated platform/);
  write("win", "early-bootstrap-824-a.js", "target");
  write("win", "shared-1-b.js", "target");
  write("win", "main-stale.js", "unrelated");
  write("win", "old.js.map", "target");
  assert.deepEqual(locateBuildTargets(options).map((entry) => path.basename(entry.path)), [
    "early-bootstrap-824-a.js", "shared-1-b.js",
  ]);
  write("mac-arm64", "main-abc.js", "unrelated");
  assert.throws(() => locateBuildTargets(options), /no matching build chunks for mac-arm64/);
  assert.equal(locateBuildTargets({ ...options, platform: "win" }).length, 2);
  assert.throws(() => locateBuildTargets({ ...options, platform: "mac-x64" }), /directory missing/);
  write("mac-arm64", "main-abc.js", "target");
  assert.equal(locateBuildTargets(options).length, 3);
});

/** 创建带前端 assets 的平台夹具，返回 src 根目录。 */
function frontendFixture(t, { newLayout = false, oldLayout = false, bareAsar = false } = {}) {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-webview-"));
  t.after(() => fs.rmSync(srcDir, { recursive: true, force: true }));
  if (bareAsar) fs.mkdirSync(path.join(srcDir, "win", "_asar"), { recursive: true });
  if (newLayout) {
    const root = path.join(srcDir, "mac-arm64", "_webview", "webview");
    fs.mkdirSync(path.join(root, "assets", "async"), { recursive: true });
    fs.mkdirSync(path.join(root, "locales"), { recursive: true });
    fs.writeFileSync(path.join(root, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(root, "assets", "async", "1.abc.js"), "fixture");
    // sync-upstream 解包 app.asar 后必然有 _asar。
    fs.mkdirSync(path.join(srcDir, "mac-arm64", "_asar"), { recursive: true });
  }
  if (oldLayout) {
    const assets = path.join(srcDir, "win", "_asar", "webview", "assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "app-main-1.js"), "fixture");
  }
  return srcDir;
}

test("前端根目录优先命中 26.1209 的 _webview 拆分布局", (t) => {
  const srcDir = frontendFixture(t, { newLayout: true });

  assert.equal(
    resolveWebviewRoot(srcDir, "mac-arm64"),
    path.join(srcDir, "mac-arm64", "_webview", "webview"),
  );
  assert.equal(
    webviewAssetsDir(srcDir, "mac-arm64"),
    path.join(srcDir, "mac-arm64", "_webview", "webview", "assets"),
  );
  assert.equal(webviewAssetsDir(srcDir, "win"), null);
});

test("旧版 app.asar 内的 webview 目录仍可回退", (t) => {
  const srcDir = frontendFixture(t, { oldLayout: true });

  assert.equal(
    resolveWebviewRoot(srcDir, "win"),
    path.join(srcDir, "win", "_asar", "webview"),
  );
  assert.equal(webviewAssetsDir(srcDir, "mac-arm64"), null);
});

test("前端资源缺失时显式平台与自动枚举都必须报错", (t) => {
  const srcDir = frontendFixture(t, { bareAsar: true });

  assert.throws(
    () => resolveFrontendPlatforms("win", srcDir),
    /win: frontend assets not found/,
  );
  // _asar 已生成却完全没有前端目录：结构漂移，不能静默跳过。
  assert.throws(
    () => resolveFrontendPlatforms(undefined, srcDir),
    /win: frontend assets not found/,
  );
  assert.throws(
    () => resolveFrontendPlatforms(undefined, path.join(srcDir, "missing")),
    /frontend assets not found/,
  );
});

test("自动枚举只返回同时具备两种布局的前端平台", (t) => {
  const srcDir = frontendFixture(t, { newLayout: true, oldLayout: true });

  assert.deepEqual(resolveFrontendPlatforms(undefined, srcDir), ["mac-arm64", "win"]);
  assert.deepEqual(resolveFrontendPlatforms("win", srcDir), ["win"]);
});

test("locateBundles 在前端拆分布局与旧布局下都能定位分片", (t) => {
  const srcDir = frontendFixture(t, { newLayout: true, oldLayout: true });

  assert.equal(
    locateBundles({ dir: "assets", pattern: /^app-main-.*\.js$/, platform: "win", srcDir }).length,
    1,
  );
  assert.equal(
    locateBundles({ dir: "assets", pattern: /^app-main-.*\.js$/, platform: "mac-arm64", srcDir }).length,
    0,
  );
});

test("runCli 把补丁错误转成 [x] 输出和退出码 1", (t) => {
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  const messages = [];
  console.error = (message) => messages.push(message);
  t.after(() => {
    console.error = originalError;
    process.exitCode = originalExitCode;
  });

  process.exitCode = undefined;
  runCli(() => {
    throw new Error("win: frontend assets not found");
  });

  assert.deepEqual(messages, ["  [x] win: frontend assets not found"]);
  assert.equal(process.exitCode, 1);
  // 正常退出不应改动退出码。
  process.exitCode = undefined;
  runCli(() => {});
  assert.equal(process.exitCode, undefined);
});
