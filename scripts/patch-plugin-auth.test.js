const test = require("node:test");
const assert = require("node:assert/strict");
const { parse } = require("acorn");

const {
  AUTH_GATE_MARKER,
  collectPatches,
  findOpenAiAuthGatePatches,
  hasClosedAuthGate,
} = require("./patch-plugin-auth");

/** 26.1209 的插件认证闸门形态。 */
const GATE_SOURCE =
  "function canUsePlugin({requiresOpenaiAuth:e,account:t}){" +
  'return e&&t?.type!=="chatgpt"&&t?.type!=="apiKey"}';

function parseModule(source) {
  return parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

test("26.1209 认证闸门替换为带标记的 !1", () => {
  const ast = parseModule(GATE_SOURCE);
  const patches = findOpenAiAuthGatePatches(ast, GATE_SOURCE);

  assert.equal(patches.length, 1);
  assert.equal(patches[0].replacement, `!1${AUTH_GATE_MARKER}`);

  const patched = GATE_SOURCE.replace(patches[0].original, patches[0].replacement);
  assert.match(patched, /codex-plugin-auth-gate/);
  assert.equal(hasClosedAuthGate(parseModule(patched), patched), true);
  assert.equal(findOpenAiAuthGatePatches(parseModule(patched), patched).length, 0);
});

test("历史版本写入的裸 !1 视为已收口", () => {
  const source =
    "function canUsePlugin({requiresOpenaiAuth:e,account:t}){return !1}";
  assert.equal(hasClosedAuthGate(parseModule(source), source), true);
});

test("反向谓词（=== chatgpt）不会被整体替换，避免把语义改反", () => {
  const source =
    "function canUsePlugin({requiresOpenaiAuth:e,account:t}){" +
    'return e&&t?.type==="chatgpt"&&t?.type!=="apiKey"}';

  assert.equal(findOpenAiAuthGatePatches(parseModule(source), source).length, 0);
  assert.equal(hasClosedAuthGate(parseModule(source), source), false);
});

test("同签名的其他函数不被当成认证闸门", () => {
  const source =
    "function canUsePlugin({requiresOpenaiAuth:e,account:t}){" +
    "if(e)return t;return null}";

  assert.equal(findOpenAiAuthGatePatches(parseModule(source), source).length, 0);
});

test("collectPatches 的 auth 规则同时覆盖旧版与新版闸门", () => {
  const legacy = "function isSupported(e){return e!==`chatgpt`}";
  const legacyPatches = collectPatches(parseModule(legacy), legacy, ["auth"]);
  assert.equal(legacyPatches.length, 1);
  assert.equal(legacyPatches[0].id, "plugin_auth_gate");

  const modernPatches = collectPatches(parseModule(GATE_SOURCE), GATE_SOURCE, ["auth"]);
  assert.equal(modernPatches.length, 1);
  assert.equal(modernPatches[0].replacement, `!1${AUTH_GATE_MARKER}`);
});