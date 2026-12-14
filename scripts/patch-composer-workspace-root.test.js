const test = require("node:test");
const assert = require("node:assert/strict");

const {
  findComposerBundles,
  hasNativeWorkspaceRootPropagation,
} = require("./patch-composer-workspace-root");

/** 26.1209 的原生解析器：参数齐全且函数体真的用这两个参数决策。 */
const NATIVE_RESOLVER =
  "function({localConversationCwd:e,selectedRemoteProjectPath:t,defaultCwd:n," +
  "workspaceRoots:o,activeWorkspaceRoot:a,codexHome:l,canUseProjectlessThreads:i}){" +
  "if(e)return e;if(t)return t;if(n)return n;" +
  'let s=o.find(e=>(0,r.n9x)(e,l??void 0));return s||(a&&"/"!==a?a:i?r.m20:"/")}';

/** 同签名壳函数：返回值没有用到 workspaceRoots / activeWorkspaceRoot。 */
const SHELL_RESOLVER =
  "function({localConversationCwd:e,selectedRemoteProjectPath:t,defaultCwd:n," +
  "workspaceRoots:o,activeWorkspaceRoot:a,codexHome:l,canUseProjectlessThreads:i}){" +
  'return e||t||n||"/"}';

test("26.1209 原生工作目录解析器识别为 native", () => {
  assert.equal(
    hasNativeWorkspaceRootPropagation(NATIVE_RESOLVER, 'const q="active-workspace-roots";'),
    true,
  );
});

test("同签名的壳函数不算 native（要求函数体真的使用两个参数）", () => {
  assert.equal(hasNativeWorkspaceRootPropagation(SHELL_RESOLVER), false);
});

test("缺少 active-workspace-roots 查询时不算 native", () => {
  assert.equal(
    hasNativeWorkspaceRootPropagation(NATIVE_RESOLVER, ""),
    false,
  );
});

test("查询键在同平台其他 chunk 时仍可识别，但必须自证函数体有效", () => {
  assert.equal(
    hasNativeWorkspaceRootPropagation(NATIVE_RESOLVER, 'const q="active-workspace-roots";'),
    true,
  );
  assert.equal(
    hasNativeWorkspaceRootPropagation(SHELL_RESOLVER, 'const q="active-workspace-roots";'),
    false,
  );
});

test("没有解析器签名时不定位任何 bundle", () => {
  // findComposerBundles 依赖真实 src/，这里只验证导出的判断函数不会误判。
  assert.equal(
    hasNativeWorkspaceRootPropagation("const workspaceRoots=[];", 'const q="active-workspace-roots";'),
    false,
  );
  assert.equal(typeof findComposerBundles, "function");
});