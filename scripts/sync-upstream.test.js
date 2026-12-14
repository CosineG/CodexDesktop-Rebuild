const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  assembleOutput,
  selectWindowsPackage,
  validateWindowsPackage,
} = require("./sync-upstream");

const ARM64_PACKAGE = {
  name: "OpenAI.Codex_26.715.10079.0_arm64__2p2nqsd0c76g0.msix",
};
const X64_PACKAGE = {
  name: "OpenAI.Codex_26.715.10079.0_x64__2p2nqsd0c76g0.msix",
};

function createExtractDir(t, architecture, version = "26.715.10079.0") {
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-msix-test-"));
  t.after(() => fs.rmSync(extractDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(extractDir, "AppxManifest.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10">
  <Identity Name="OpenAI.Codex" ProcessorArchitecture="${architecture}" Version="${version}" />
</Package>\n`
  );
  return extractDir;
}

test("ARM64 排在前面时仍选择 x64 MSIX", () => {
  assert.equal(selectWindowsPackage([ARM64_PACKAGE, X64_PACKAGE]), X64_PACKAGE);
});

test("商店返回多个乱序版本时选最新 x64 且不修改原列表", () => {
  const latest = { name: "OpenAI.Codex_26.1016.6573.0_x64__2p2nqsd0c76g0.msix" };
  const previous = { name: "OpenAI.Codex_26.917.9434.0_x64__2p2nqsd0c76g0.msix" };
  const list = [previous, ARM64_PACKAGE, latest];
  assert.equal(selectWindowsPackage(list), latest);
  assert.deepEqual(list, [previous, ARM64_PACKAGE, latest]);
});

test("没有 x64 MSIX 时直接失败", () => {
  assert.throws(
    () => selectWindowsPackage([ARM64_PACKAGE]),
    /No Windows x64 MSIX package found/
  );
});

test("不会把其他 x64 依赖包当成 Codex 主包", () => {
  assert.throws(
    () => selectWindowsPackage([{
      name: "Microsoft.VCLibs_14.0.0.0_x64__8wekyb3d8bbwe.msix",
    }]),
    /No Windows x64 MSIX package found/
  );
});

test("解压后的 x64 清单通过校验", (t) => {
  const extractDir = createExtractDir(t, "x64");
  assert.deepEqual(
    validateWindowsPackage(extractDir, {
      architecture: "x64",
      version: "26.715.10079.0",
    }),
    { architecture: "x64", version: "26.715.10079.0" }
  );
});

test("解压后的 ARM64 清单无法进入 x64 构建", (t) => {
  const extractDir = createExtractDir(t, "arm64");
  assert.throws(
    () => validateWindowsPackage(extractDir, {
      architecture: "x64",
      version: "26.715.10079.0",
    }),
    /architecture mismatch: expected x64, got arm64/
  );
});

test("包名版本和清单版本不一致时直接失败", (t) => {
  const extractDir = createExtractDir(t, "x64", "26.715.10080.0");
  assert.throws(
    () => validateWindowsPackage(extractDir, {
      architecture: "x64",
      version: "26.715.10079.0",
    }),
    /version mismatch: expected 26\.715\.10079\.0, got 26\.715\.10080\.0/
  );
});

/** 把目录打包成 asar，返回 asar 路径。 */
async function packFixture(t, root, name, files) {
  const { createPackage } = require("@electron/asar");
  const contentDir = path.join(root, `${name}-content`);
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(contentDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const asarPath = path.join(root, `${name}.asar`);
  await createPackage(contentDir, asarPath);
  t.after(() => fs.rmSync(contentDir, { recursive: true, force: true }));
  return asarPath;
}

/** 构造 Resources 目录，可选是否带 26.1209 的 webview.asar。 */
async function createResources(t, { webviewAsar }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sync-assemble-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, "Resources");
  fs.mkdirSync(resources, { recursive: true });

  const appAsar = await packFixture(t, root, "app", {
    "package.json": JSON.stringify({ main: ".vite/build/main.js" }),
    ".vite/build/main.js": "// main",
  });
  fs.copyFileSync(appAsar, path.join(resources, "app.asar"));
  fs.writeFileSync(path.join(resources, "codex"), "binary");

  if (webviewAsar) {
    const webview = await packFixture(t, root, "webview", {
      "webview/index.html": "<html></html>",
      "webview/assets/async/1.abc.js": "// chunk",
    });
    fs.copyFileSync(webview, path.join(resources, "webview.asar"));
  }

  return { root, resources };
}

/** assembleOutput 的日志对断言无意义，静默以保持测试输出干净。 */
function silenceLog(t) {
  const original = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = original;
  });
}

test("26.1209 拆分包：解包 webview.asar 到 _webview 且不再拷贝原件", async (t) => {
  const { root, resources } = await createResources(t, { webviewAsar: true });
  const dest = path.join(root, "out");
  silenceLog(t);

  assembleOutput(resources, dest, "test");

  assert.ok(fs.existsSync(path.join(dest, "_webview", "webview", "index.html")));
  assert.ok(fs.existsSync(path.join(dest, "_webview", "webview", "assets", "async", "1.abc.js")));
  assert.ok(fs.existsSync(path.join(dest, "_asar", "package.json")));
  // webview.asar 由 prepare-src 重新打包，不得把 416MB 原件再拷一份。
  assert.equal(fs.existsSync(path.join(dest, "webview.asar")), false);
  assert.ok(fs.existsSync(path.join(dest, "codex")));
});

test("旧上游包没有 webview.asar 时不生成 _webview", async (t) => {
  const { root, resources } = await createResources(t, { webviewAsar: false });
  const dest = path.join(root, "out");
  silenceLog(t);

  assembleOutput(resources, dest, "test");

  assert.equal(fs.existsSync(path.join(dest, "_webview")), false);
  // 旧布局前端仍在 app.asar 内。
  assert.ok(fs.existsSync(path.join(dest, "_asar")));
});

test("重复 assembleOutput 会清掉上次解包的 _webview", async (t) => {
  const first = await createResources(t, { webviewAsar: true });
  const dest = path.join(first.root, "out");
  silenceLog(t);
  assembleOutput(first.resources, dest, "test");
  assert.ok(fs.existsSync(path.join(dest, "_webview")));

  const second = await createResources(t, { webviewAsar: false });
  assembleOutput(second.resources, dest, "test");
  assert.equal(fs.existsSync(path.join(dest, "_webview")), false);
});
