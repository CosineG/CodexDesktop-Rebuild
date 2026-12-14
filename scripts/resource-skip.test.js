const test = require("node:test");
const assert = require("node:assert/strict");

const { resourceSkipSet } = require("./resource-skip");

/** 排序后比较，避免依赖 Set 的插入顺序。 */
const sorted = (set) => [...set].sort();

// Linux：除恒跳过的 _asar/_webview 外，还跳过 macOS 专属资源、app.asar 与独立 webview.asar。
const LINUX_SKIP = [
  "Assets.car",
  "_asar",
  "_webview",
  "app.asar",
  "app.asar.unpacked",
  "codex-notification.wav",
  "codexTemplate.png",
  "codexTemplate@2x.png",
  "electron.icns",
  "native",
  "node",
  "node_repl",
  "webview.asar",
];

// mac/win：只跳过打包用的解包目录。
const UPSTREAM_SKIP = ["_asar", "_webview"];

test("Linux 跳过集合完整覆盖全部 macOS 专属资源", () => {
  assert.deepEqual(sorted(resourceSkipSet({ platform: "linux", arch: "x64" })), LINUX_SKIP);
});

test("mac/win 只跳过解包目录，仍拷贝 webview.asar 与 app.asar", () => {
  assert.deepEqual(sorted(resourceSkipSet({ platform: "darwin", arch: "arm64" })), UPSTREAM_SKIP);
  assert.deepEqual(sorted(resourceSkipSet({ platform: "darwin", arch: "x64" })), UPSTREAM_SKIP);
  assert.deepEqual(sorted(resourceSkipSet({ platform: "win32", arch: "x64" })), UPSTREAM_SKIP);
});