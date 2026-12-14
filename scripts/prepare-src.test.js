const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { planFrontendLayout } = require("./prepare-src");
const { removeDevWebviewLink } = require("./asar-util");

/**
 * 造一个平台目录夹具。
 * @param {import("node:test").TestContext} t
 * @param {{split?: boolean, legacy?: boolean}} [options]
 */
function createPlatform(t, { split = false, legacy = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-prepare-src-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const srcDir = path.join(root, "src");
  const sourceDir = path.join(srcDir, "mac-arm64");
  fs.mkdirSync(sourceDir, { recursive: true });

  if (split) {
    const webview = path.join(sourceDir, "_webview", "webview");
    fs.mkdirSync(path.join(webview, "assets"), { recursive: true });
    fs.writeFileSync(path.join(webview, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(webview, "assets", "app.js"), "// chunk");
  }
  if (legacy) {
    const webview = path.join(sourceDir, "_asar", "webview");
    fs.mkdirSync(path.join(webview, "assets"), { recursive: true });
    fs.writeFileSync(path.join(webview, "index.html"), "<html></html>");
  }
  return { root, srcDir, sourceDir };
}

/**
 * 复刻上游 early-bootstrap 的渲染目录解析回退分支：
 * 入口在 app 根内两层以下时返回 `<根>/webview`。
 */
function runtimeWebviewDir(entryDir) {
  return path.join(entryDir, "..", "..", "webview");
}

test("mac/win 计划：_webview 重打包成 Resources/webview.asar，不平铺 src/webview", (t) => {
  const { srcDir, sourceDir } = createPlatform(t, { split: true });

  const plan = planFrontendLayout({
    platform: "mac-arm64",
    sourceDir,
    srcDir,
    isLinux: false,
  });

  assert.equal(plan.error, null);
  assert.equal(plan.frontendRoot, path.join(sourceDir, "_webview", "webview"));
  assert.deepEqual(plan.webviewAsar, {
    contentDir: path.join(sourceDir, "_webview"),
    asarPath: path.join(sourceDir, "webview.asar"),
  });
  assert.equal(plan.flatten, null);
  assert.equal(plan.staleWebviewAsar, null);
});

test("mac/win 计划：旧布局没有 _webview 时删除残留 webview.asar", (t) => {
  const { srcDir, sourceDir } = createPlatform(t, { legacy: true });

  const plan = planFrontendLayout({
    platform: "mac-arm64",
    sourceDir,
    srcDir,
    isLinux: false,
  });

  assert.equal(plan.frontendRoot, path.join(sourceDir, "_asar", "webview"));
  assert.equal(plan.webviewAsar, null);
  assert.equal(plan.flatten, null);
  assert.equal(plan.staleWebviewAsar, path.join(sourceDir, "webview.asar"));
});

test("Linux 计划：_webview/webview 平铺成 src/webview，且不产出 webview.asar", (t) => {
  const { srcDir, sourceDir } = createPlatform(t, { split: true });

  const plan = planFrontendLayout({
    platform: "linux-x64",
    sourceDir,
    srcDir,
    isLinux: true,
  });

  assert.equal(plan.error, null);
  assert.deepEqual(plan.flatten, {
    from: path.join(sourceDir, "_webview", "webview"),
    to: path.join(srcDir, "webview"),
  });
  assert.equal(plan.webviewAsar, null);
  assert.equal(plan.staleWebviewAsar, null);
});

test("Linux 平铺后的入口能被上游 x() 回退路径解析到 index.html", (t) => {
  const { srcDir, sourceDir } = createPlatform(t, { split: true });
  const plan = planFrontendLayout({
    platform: "linux-x64",
    sourceDir,
    srcDir,
    isLinux: true,
  });

  // 复刻 prepare-src 的平铺动作（只拷目录，测试用递归复制足够）。
  fs.cpSync(plan.flatten.from, plan.flatten.to, { recursive: true });

  // 产物入口：app.asar/src/.vite/build/early-bootstrap.js
  const entryDir = path.join(srcDir, ".vite", "build");
  assert.equal(
    fs.existsSync(path.join(runtimeWebviewDir(entryDir), "index.html")),
    true,
  );
});

test("mac/win 计划把 asar 留在平台目录里，不制造 src/webview 平铺", (t) => {
  const { srcDir, sourceDir } = createPlatform(t, { split: true });
  const plan = planFrontendLayout({
    platform: "mac-arm64",
    sourceDir,
    srcDir,
    isLinux: false,
  });

  // build-from-upstream 打进产物 Resources；forge 链路则由 packageAfterCopy
  // 从平台目录复制 webview.asar。两条都不落 src/webview。
  assert.equal(plan.webviewAsar.asarPath, path.join(sourceDir, "webview.asar"));
  assert.match(path.relative(srcDir, plan.webviewAsar.asarPath), /^mac-arm64[\\/]webview\.asar$/);
  assert.equal(plan.flatten, null);
  assert.equal(fs.existsSync(path.join(srcDir, "webview")), false);
});

test("两种布局都没有前端资源时明确报错", (t) => {
  const { srcDir, sourceDir } = createPlatform(t);

  const mac = planFrontendLayout({ platform: "mac-arm64", sourceDir, srcDir, isLinux: false });
  assert.equal(mac.error, "mac-arm64: frontend assets not found");
  assert.equal(mac.frontendRoot, null);

  const linux = planFrontendLayout({ platform: "linux-arm64", sourceDir, srcDir, isLinux: true });
  assert.equal(linux.error, "linux-arm64: frontend assets not found");
});

test("移除 dev 链接只删链接本身，不动旧版真实目录", (t) => {
  const { sourceDir } = createPlatform(t, { split: true });
  const linkPath = path.join(sourceDir, "_asar", "webview");
  fs.mkdirSync(path.join(sourceDir, "_asar"), { recursive: true });

  // 链接指向 _webview/webview
  fs.symlinkSync(
    path.join(sourceDir, "_webview", "webview"),
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.equal(removeDevWebviewLink(linkPath), true);
  assert.equal(fs.existsSync(linkPath), false);
  assert.equal(fs.existsSync(path.join(sourceDir, "_webview", "webview", "index.html")), true);

  // 真实目录（旧布局）不能删除
  const legacy = createPlatform(t, { legacy: true });
  assert.equal(
    removeDevWebviewLink(path.join(legacy.sourceDir, "_asar", "webview")),
    false,
  );
  assert.equal(fs.existsSync(path.join(legacy.sourceDir, "_asar", "webview", "index.html")), true);
});