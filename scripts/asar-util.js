/**
 * ASAR 打包产物的结构断言与 dev 链接清理。
 * 26.1209 起前端独立打包成 `webview.asar`，需要在不解开 417MB 包的前提下确认
 * 包内确实有 `webview/index.html` 与 `webview/assets`，避免打出空包后运行时白屏。
 */
const fs = require("fs");
const path = require("path");
const { getRawHeader } = require("@electron/asar");

/**
 * 读取 asar 的 header JSON（只读头部，不加载文件内容）。
 * @param {string} asarPath asar 文件路径
 * @returns {object} header 根节点（含 files）
 */
function readAsarHeader(asarPath) {
  return getRawHeader(asarPath).header;
}

/**
 * 判断 header 中是否存在相对路径对应的条目（目录或文件）。
 * @param {object} header asar header 根节点
 * @param {string} relativePath 包内相对路径，如 "webview/index.html"
 * @returns {boolean} 是否存在
 */
function asarHeaderHasPath(header, relativePath) {
  let node = header;
  for (const segment of String(relativePath).replace(/\\/g, "/").split("/")) {
    if (!segment) continue;
    node = node?.files?.[segment];
    if (!node) return false;
  }
  return Boolean(node);
}

/**
 * 断言 asar 内含指定条目，缺失时抛错。
 * @param {string} asarPath asar 文件路径
 * @param {string} relativePath 包内相对路径
 * @returns {string} 原样返回 asarPath，便于链式使用
 */
function assertAsarHasPath(asarPath, relativePath) {
  if (!fs.existsSync(asarPath)) {
    throw new Error(`${path.basename(asarPath)} not generated: ${asarPath}`);
  }
  if (!asarHeaderHasPath(readAsarHeader(asarPath), relativePath)) {
    throw new Error(`${path.basename(asarPath)} is missing ${relativePath}`);
  }
  return asarPath;
}

/**
 * 删除 start-dev 在 `_asar/webview` 建的前端链接。
 *
 * 该链接指向 `_webview/webview`，若被打进 app.asar 会写成
 * `{"link":"<开发机绝对路径>"}` 条目（不报错但发布包无效），所以打包前必须清理。
 * 只删除链接本身，绝不动旧版真实的 `_asar/webview` 目录。
 * @param {string} linkPath 待检查的路径
 * @returns {boolean} 是否删除了链接
 */
function removeDevWebviewLink(linkPath) {
  let stat;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return false;
  }
  if (!stat.isSymbolicLink()) return false;
  try {
    fs.unlinkSync(linkPath);
  } catch {
    fs.rmdirSync(linkPath);
  }
  return true;
}

module.exports = {
  asarHeaderHasPath,
  assertAsarHasPath,
  readAsarHeader,
  removeDevWebviewLink,
};