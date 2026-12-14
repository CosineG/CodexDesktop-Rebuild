/**
 * forge `packageAfterCopy` 的资源跳过集合。
 * 抽成纯函数是为了让「Linux 跳过独立 webview.asar、mac/win 不跳」这类规则有回归测试。
 */

/** macOS 专属文件（Linux 包不需要）。 */
const MACOS_ONLY_FILES = new Set([
  "node", "node_repl",
  "electron.icns", "Assets.car",
  "codexTemplate.png", "codexTemplate@2x.png",
  "app.asar", "codex-notification.wav",
]);

/** macOS 专属目录（Linux 包不需要）。 */
const MACOS_ONLY_DIRS = new Set(["native", "app.asar.unpacked"]);

/**
 * 计算要跳过的资源条目名。
 * - `_asar` / `_webview` 恒跳过：前者已重打包或由 forge 打包，后者已重打包为 webview.asar；
 * - Linux 额外跳过 macOS 专属文件/目录、`app.asar` 与独立的 `webview.asar`（前端已平铺进 src/webview）。
 * `arch` 目前不参与判定（保留给未来的架构相关跳过，架构过滤在 forge.config 里单独处理）。
 * @param {{platform: string, arch?: string}} input forge 的 platform 与 arch
 * @returns {Set<string>} 跳过集合
 */
function resourceSkipSet({ platform }) {
  const skip = new Set(["_asar", "_webview"]);
  if (platform === "linux") {
    for (const name of MACOS_ONLY_FILES) skip.add(name);
    for (const name of MACOS_ONLY_DIRS) skip.add(name);
    // 前端在 app.asar 的 src/webview 里，独立 asar 会变成 417MB 死文件。
    skip.add("webview.asar");
  }
  return skip;
}

module.exports = { resourceSkipSet, MACOS_ONLY_DIRS, MACOS_ONLY_FILES };