#!/usr/bin/env node
/**
 * Post-build patch: Remove plugin auth gate + force browser-use available
 *
 * Rule 1 — Plugin auth gate (gradient-*.js or similar):
 *   AST match: function(X) { return X !== `chatgpt` }
 *   Replace expression with !1 (always allow non-chatgpt auth)
 *
 * Rule 2 — Browser-use availability (use-in-app-browser-use-availability-*.js):
 *   AST match: function containing featureName:`browser_use` that returns
 *   {allowed:X, available:Y, isLoading:Z}
 *   Replace allowed/available values with !0
 *
 * Rule 3 — Statsig gate bypass (any chunk):
 *   AST match: CallExpression `identifier(numericStringLiteral)` where the call
 *   appears inside a function that also references featureName strings like
 *   `browser_use`, `computer_use`, `browser_use_external`
 *   Replace the call with !0
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { listJavaScriptFiles, relPath, resolveFrontendPlatforms, runCli, SRC_DIR, webviewAssetsDir } = require("./patch-util");

function walk(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (node.type) visitor(node);
  for (const key of Object.keys(node)) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child)
        if (item && typeof item === "object" && item.type) walk(item, visitor);
    } else if (child && typeof child === "object" && child.type) {
      walk(child, visitor);
    }
  }
}

function getLiteralValue(node) {
  if (!node) return null;
  if (node.type === "Literal") return node.value;
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  )
    return node.quasis[0].value.cooked;
  return null;
}

function nodeContainsString(node, source, str) {
  return source.slice(node.start, node.end).includes(str);
}

// ── Rule 1: Plugin auth — function(e){return e!==`chatgpt`} → !1 ──

function findPluginAuthPatches(ast, source) {
  const patches = [];
  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration" && node.type !== "FunctionExpression")
      return;
    const body = node.body;
    if (!body || body.type !== "BlockStatement" || body.body.length !== 1) return;
    const ret = body.body[0];
    if (ret.type !== "ReturnStatement" || !ret.argument) return;
    const arg = ret.argument;
    if (arg.type !== "BinaryExpression" || arg.operator !== "!==") return;
    if (
      getLiteralValue(arg.left) !== "chatgpt" &&
      getLiteralValue(arg.right) !== "chatgpt"
    )
      return;
    const expr = source.slice(arg.start, arg.end);
    if (expr === "!1") return;
    patches.push({
      id: "plugin_auth_gate",
      start: arg.start,
      end: arg.end,
      replacement: "!1",
      original: expr,
    });
  });
  return patches;
}

// ── Rule 1b: 26.1209 起认证闸门改为“必须有 ChatGPT / API key 账号”的谓词 ──
// function({requiresOpenaiAuth:e,account:t}){return e&&t?.type!=="chatgpt"&&t?.type!=="apiKey"}
// 整段布尔表达式替换为 !1（带标记），等价于“永不需要额外认证”。
// 只认 `!=="chatgpt"` 形态，避免上游改成反向谓词（===）时被整体替换成 !1。

const AUTH_GATE_MARKER = "/*codex-plugin-auth-gate*/";

function findAuthGateFunction(node) {
  if (node.type !== "FunctionDeclaration" && node.type !== "FunctionExpression") {
    return null;
  }
  if (node.params.length !== 1 || node.params[0].type !== "ObjectPattern") return null;
  const names = node.params[0].properties.map(
    (property) => property.key?.name ?? property.key?.value,
  );
  if (!names.includes("requiresOpenaiAuth") || !names.includes("account")) return null;
  const body = node.body;
  if (!body || body.type !== "BlockStatement" || body.body.length !== 1) return null;
  const ret = body.body[0];
  if (ret.type !== "ReturnStatement" || !ret.argument) return null;
  return ret.argument;
}

function findOpenAiAuthGatePatches(ast, source) {
  const patches = [];
  walk(ast, (node) => {
    const argument = findAuthGateFunction(node);
    if (!argument) return;
    const expr = source.slice(argument.start, argument.end);
    // 必须仍是 `!=="chatgpt"` 反向判断，且尚未被本补丁收口。
    if (!/!==\s*[`'"]chatgpt[`'"]/.test(expr)) return;
    if (expr.includes(AUTH_GATE_MARKER)) return;
    patches.push({
      id: "plugin_auth_gate",
      start: argument.start,
      end: argument.end,
      replacement: `!1${AUTH_GATE_MARKER}`,
      original: expr,
    });
  });
  return patches;
}

/** 认证闸门是否已收口：命中本补丁标记，或历史版本写入的裸 `!1`。 */
function hasClosedAuthGate(ast, source) {
  let closed = false;
  walk(ast, (node) => {
    if (closed) return;
    const argument = findAuthGateFunction(node);
    if (!argument) return;
    const expr = source.slice(argument.start, argument.end);
    if (expr === "!1" || expr.startsWith("!1") && expr.includes(AUTH_GATE_MARKER)) {
      closed = true;
    }
  });
  return closed;
}

// ── Rule 6: Force /goal slash command available ──
// The goal feature is gated by: gate(ID) && config.goals === true && mode !== 'cloud'
// AST match: LogicalExpression chain containing `goals` string AND a gate call,
// replace with just the mode check (X !== `cloud`).

function findGoalGatePatches(ast, source) {
  const patches = [];
  walk(ast, (node) => {
    if (node.type !== "LogicalExpression" || node.operator !== "&&") return;
    const slice = source.slice(node.start, node.end);
    // Must contain `goals` config check and `cloud` mode check
    if (!slice.includes("`goals`") && !slice.includes('"goals"')) return;
    if (!slice.includes("`cloud`") && !slice.includes('"cloud"')) return;
    // Must contain a gate call (identifier with numeric string arg)
    let hasGateCall = false;
    walk(node, (inner) => {
      if (inner.type !== "CallExpression") return;
      if (inner.callee?.type !== "Identifier") return;
      if (inner.arguments?.length !== 1) return;
      const val = getLiteralValue(inner.arguments[0]);
      if (val && /^\d{6,}$/.test(val)) hasGateCall = true;
    });
    if (!hasGateCall) return;
    // The rightmost operand is the mode check (X !== `cloud`).
    // In A && B && C, node.right is C.
    const right = node.right;
    const rightSrc = source.slice(right.start, right.end);
    if (!rightSrc.includes("cloud")) return;
    const fullSrc = source.slice(node.start, node.end);
    if (fullSrc === rightSrc) return;
    patches.push({
      id: "goal_gate_bypass",
      start: node.start,
      end: node.end,
      replacement: rightSrc,
      original: fullSrc.slice(0, 50) + "...",
    });
  });
  return patches;
}

// ── Rule 2: Force browser-use availability ──
// Find functions that return {allowed:X, available:Y, isLoading:Z}
// and contain featureName:`browser_use` (not browser_use_external).

function findBrowserAvailPatches(ast, source) {
  const patches = [];

  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration" && node.type !== "FunctionExpression")
      return;
    const slice = source.slice(node.start, node.end);
    // Must contain a use-availability featureName
    if (
      !slice.includes("`browser_use`") &&
      !slice.includes("`browser_use_external`") &&
      !slice.includes("`computer_use`")
    ) return;

    // Find return objects containing {available:X, ...} with isLoading
    // Matches both {allowed,available,isLoading} and {available,isFetching,isLoading}
    walk(node, (inner) => {
      if (inner.type !== "ObjectExpression") return;
      const props = inner.properties;
      if (!props || props.length < 3) return;
      const keys = props.map((p) => p.key?.name || p.key?.value);
      if (!keys.includes("available") || !keys.includes("isLoading")) return;

      for (const prop of props) {
        const name = prop.key?.name || prop.key?.value;
        if (name === "allowed" || name === "available") {
          const val = source.slice(prop.value.start, prop.value.end);
          if (val === "!0") continue;
          patches.push({
            id: `browser_use_${name}`,
            start: prop.value.start,
            end: prop.value.end,
            replacement: "!0",
            original: val,
          });
        }
      }
    });
  });

  return patches;
}

// ── Rule 3: Statsig gate bypass ──
// Match: identifier(`numericString`) inside a function that also contains
// a known feature name like browser_use, computer_use, etc.
// This catches gate calls regardless of their numeric ID.

const FEATURE_CONTEXTS = new Set([
  "browser_use",
  "computer_use",
  "browser_use_external",
]);

function findStatsigGatePatches(ast, source) {
  const patches = [];

  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration" && node.type !== "FunctionExpression")
      return;
    const slice = source.slice(node.start, node.end);
    // Must contain a known feature context
    let hasFeatureContext = false;
    for (const feat of FEATURE_CONTEXTS) {
      if (slice.includes(`\`${feat}\``) || slice.includes(`"${feat}"`)) {
        hasFeatureContext = true;
        break;
      }
    }
    if (!hasFeatureContext) return;

    // Find CallExpression: identifier(`numericString`)
    walk(node, (inner) => {
      if (inner.type !== "CallExpression") return;
      if (inner.callee?.type !== "Identifier") return;
      if (inner.arguments?.length !== 1) return;
      const argVal = getLiteralValue(inner.arguments[0]);
      if (!argVal || !/^\d{6,}$/.test(argVal)) return;

      const expr = source.slice(inner.start, inner.end);
      if (expr === "!0") return;

      patches.push({
        id: `statsig_gate_${argVal}`,
        start: inner.start,
        end: inner.end,
        replacement: "!0",
        original: expr,
      });
    });
  });

  return patches;
}

// ── Rule 4: Force default desktop feature availability to true ──
// The main process has a default features object with all values false.
// This prevents bundled plugins from being installed during early startup.
// AST match: ObjectExpression with properties like inAppBrowserUse:!1, externalBrowserUseAllowed:!1, etc.

const FEATURE_KEYS = [
  "browserPane", "inAppBrowserUse", "inAppBrowserUseAllowed",
  "externalBrowserUse", "externalBrowserUseAllowed",
  "computerUse", "computerUseNodeRepl", "control", "multiWindow",
];

function findFeatureDefaultPatches(ast, source) {
  const patches = [];

  // Part A: Force default feature values from !1 to !0
  walk(ast, (node) => {
    if (node.type !== "ObjectExpression") return;
    const props = node.properties;
    if (!props || props.length < 5) return;
    const keys = props.map((p) => p.key?.name || p.key?.value);
    let matchCount = 0;
    for (const k of FEATURE_KEYS) if (keys.includes(k)) matchCount++;
    if (matchCount < 3) return;

    for (const prop of props) {
      const name = prop.key?.name || prop.key?.value;
      if (!FEATURE_KEYS.includes(name)) continue;
      const val = source.slice(prop.value.start, prop.value.end);
      if (val !== "!1") continue;
      patches.push({
        id: `feature_default_${name}`,
        start: prop.value.start,
        end: prop.value.end,
        replacement: "!0",
        original: val,
      });
    }
  });

  // Part A2: Force features.js_repl to true.
  // This is a separate object {"features.js_repl":!1} that controls whether
  // the Node.js REPL (Chrome browser control) is exposed to the model.
  walk(ast, (node) => {
    if (node.type !== "ObjectExpression") return;
    const props = node.properties;
    if (!props || props.length !== 1) return;
    const prop = props[0];
    const key = prop.key?.value;
    if (key !== "features.js_repl") return;
    const val = source.slice(prop.value.start, prop.value.end);
    if (val !== "!1") return;
    patches.push({
      id: "feature_js_repl",
      start: prop.value.start,
      end: prop.value.end,
      replacement: "!0",
      original: val,
    });
  });

  // Part B: Bypass the isAvailable filter in bundled plugins descriptor.
  // Pattern: X.filter(Y => Y.isAvailable({buildFlavor:..., features:..., platform:...}))
  // The filter callback checks features like externalBrowserUseAllowed which may be
  // false at startup. Replace the callback with ()=>!0 so all plugins are included.
  walk(ast, (node) => {
    if (node.type !== "CallExpression") return;
    if (node.callee?.type !== "MemberExpression") return;
    if (node.callee.property?.name !== "filter") return;
    if (node.arguments?.length !== 1) return;
    const cb = node.arguments[0];
    if (cb.type !== "ArrowFunctionExpression") return;
    const cbSrc = source.slice(cb.start, cb.end);
    if (!cbSrc.includes("isAvailable")) return;
    if (!cbSrc.includes("features")) return;
    if (cbSrc === "()=>!0") return;
    patches.push({
      id: "bundled_plugins_filter_bypass",
      start: cb.start,
      end: cb.end,
      replacement: "()=>!0",
      original: cbSrc.slice(0, 40) + "...",
    });
  });

  // Part C: Bypass browser-use native pipe peer authorization.
  // The BM() function checks code signing identity via a native module.
  // Ad-hoc signed builds fail because teamId !== "2DC432GLL2" (OpenAI).
  // AST match: function containing literal "browser-use-peer-authorization.node",
  // find the IfStatement whose consequent returns ()=>({authorized:!0}) —
  // that's the bypass path — force its condition to !0.
  walk(ast, (node) => {
    if (
      node.type !== "FunctionDeclaration" &&
      node.type !== "FunctionExpression"
    ) return;
    const slice = source.slice(node.start, node.end);
    if (!slice.includes("shouldIncludeBrowserUsePeerAuthorization")) return;

    // Find if(...) return ()=>({authorized:!0}) — the bypass return.
    // There are multiple returns; we want the one right before the native module load.
    // It's the IfStatement whose consequent returns an ArrowFunction with authorized:!0.
    walk(node, (inner) => {
      if (inner.type !== "IfStatement") return;
      const cons = inner.consequent;
      if (!cons) return;
      // consequent is ReturnStatement returning ArrowFunctionExpression
      const ret = cons.type === "ReturnStatement" ? cons : null;
      if (!ret || !ret.argument) return;
      if (ret.argument.type !== "ArrowFunctionExpression") return;
      // The arrow body must be an ObjectExpression with authorized:!0
      const body = ret.argument.body;
      if (!body || body.type !== "ObjectExpression") return;
      // Check for {authorized:!0} with no "reason" property
      const props = body.properties;
      const authProp = props?.find((p) => (p.key?.name || p.key?.value) === "authorized");
      const reasonProp = props?.find((p) => (p.key?.name || p.key?.value) === "reason");
      if (!authProp) return;
      const authVal = source.slice(authProp.value.start, authProp.value.end);
      if (authVal !== "!0") return;
      // Must NOT have a reason property (to distinguish from error returns)
      if (reasonProp) return;

      // Force the if-condition to !0 — but skip platform checks
      const test = inner.test;
      const testSrc = source.slice(test.start, test.end);
      if (testSrc === "!0") return;
      if (testSrc.includes("platform")) return;
      patches.push({
        id: "peer_auth_bypass",
        start: test.start,
        end: test.end,
        replacement: "!0",
        original: testSrc,
      });
    });
  });

  return patches;
}

// ── Target location ──

function locateTargets(platform) {
  const platforms = resolveFrontendPlatforms(platform);

  // 同一分片可能同时命中多条规则，按路径合并。
  const targets = new Map();
  const addTarget = (plat, fp, rules) => {
    const entry = targets.get(fp) ?? { platform: plat, path: fp, rules: new Set() };
    for (const rule of rules) entry.rules.add(rule);
    targets.set(fp, entry);
  };

  for (const plat of platforms) {
    const assetsDir = webviewAssetsDir(SRC_DIR, plat);
    if (!assetsDir) continue;

    // 根目录分片：旧版按文件名定位的功能入口。
    for (const f of fs.readdirSync(assetsDir)) {
      if (!f.endsWith(".js")) continue;
      const fp = path.join(assetsDir, f);
      const src = fs.readFileSync(fp, "utf-8");

      let dominated = false;

      // Rule 1: plugin auth — small file with chatgpt + !==
      if (src.includes("chatgpt") && src.includes("!==") && src.length < 5000) {
        addTarget(plat, fp, ["auth"]);
        dominated = true;
      }

      // Rule 2+3: browser/computer use availability
      if (
        f.startsWith("use-in-app-browser-use-availability-") ||
        f.startsWith("use-browser-agent-availability-")
      ) {
        addTarget(plat, fp, ["avail", "gate"]);
        dominated = true;
      }

      // Rule 6: composer — goal gate bypass
      if (f.startsWith("composer-") && src.includes("goalSlashCommand")) {
        addTarget(plat, fp, ["goal"]);
      }

      // Rule 1 fallback: other files with authMethod chatgpt patterns
      if (
        !dominated &&
        src.length < 10000 &&
        src.includes("chatgpt") &&
        (src.includes("authMethod") || src.includes("!=="))
      ) {
        addTarget(plat, fp, ["auth"]);
      }
    }

    // 26.1209 起界面 chunk 全部移入 async，按内容识别新版认证闸门。
    for (const file of listJavaScriptFiles(assetsDir)) {
      const fp = path.join(assetsDir, file);
      const src = fs.readFileSync(fp, "utf-8");
      if (/requiresOpenaiAuth:[\w$]+,account:[\w$]+/.test(src)) {
        addTarget(plat, fp, ["auth"]);
      }
    }

    // Rule 4: main process — force default features
    const buildDir = path.join(SRC_DIR, plat, "_asar", ".vite", "build");
    if (fs.existsSync(buildDir)) {
      for (const f of fs.readdirSync(buildDir)) {
        // 上游可将功能配置移至共享 chunk，文件名不再限定为 main-*。
        if (!f.endsWith(".js")) continue;
        const fp = path.join(buildDir, f);
        const src = fs.readFileSync(fp, "utf-8");
        if (src.includes("externalBrowserUseAllowed") && src.includes("computerUse")) {
          addTarget(plat, fp, ["features"]);
        }
      }
    }
  }

  return [...targets.values()].map((entry) => ({
    ...entry,
    rules: [...entry.rules],
  }));
}

// ── Main ──

function collectPatches(ast, source, rules) {
  const collectors = {
    auth: (ast, source) => [
      ...findPluginAuthPatches(ast, source),
      ...findOpenAiAuthGatePatches(ast, source),
    ],
    avail: findBrowserAvailPatches,
    gate: findStatsigGatePatches,
    features: findFeatureDefaultPatches,
    goal: findGoalGatePatches,
  };
  const patches = rules.flatMap((rule) => collectors[rule](ast, source));
  // 打包器的模块函数会包裹业务函数，嵌套遍历可能重复发现同一位置。
  const unique = [...new Map(patches.map((patch) =>
    [`${patch.start}:${patch.end}:${patch.replacement}`, patch])).values()]
    .sort((a, b) => b.start - a.start);
  for (let index = 1; index < unique.length; index++) {
    if (unique[index].end > unique[index - 1].start) {
      throw new Error(`Overlapping plugin patches: ${unique[index].id} / ${unique[index - 1].id}`);
    }
  }
  return unique;
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));

  const platforms = resolveFrontendPlatforms(platform);
  const targets = locateTargets(platform);

  if (targets.length === 0) {
    console.log("[x] No plugin auth or browser-use targets found");
    process.exitCode = 1;
    return;
  }

  const seen = new Set();
  const unique = targets.filter((t) => {
    if (seen.has(t.path)) return false;
    seen.add(t.path);
    return true;
  });

  // 认证闸门必须按平台至少命中一次（打补丁或已收口），否则明确失败。
  const gatePlatforms = new Set();
  let authCandidates = 0;
  let failed = 0;

  for (const bundle of unique) {
    console.log(`\n-- [${bundle.platform}] ${relPath(bundle.path)}`);
    const source = fs.readFileSync(bundle.path, "utf-8");
    console.log(`   size: ${(source.length / 1024).toFixed(1)} KB`);

    const t0 = Date.now();
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    console.log(`   parse: ${Date.now() - t0}ms`);

    const isAuthCandidate = bundle.rules.includes("auth");
    const patches = collectPatches(ast, source, bundle.rules);
    if (patches.some((patch) => patch.id === "plugin_auth_gate")) {
      gatePlatforms.add(bundle.platform);
    }
    let closed = false;
    if (isAuthCandidate) {
      authCandidates++;
      if (hasClosedAuthGate(ast, source)) {
        gatePlatforms.add(bundle.platform);
        closed = true;
        console.log("   [ok] plugin auth gate already closed");
      }
    }

    if (patches.length === 0) {
      // 与「已打补丁」区分：这里只是候选分片，没有可打的闸门。
      if (!closed) {
        console.log(
          isAuthCandidate
            ? "   [i] no plugin auth gate in this chunk"
            : "   [i] no matching gate in this chunk",
        );
      }
      continue;
    }

    if (isCheck) {
      for (const p of patches)
        console.log(`   [?] [${p.id}] offset ${p.start}: ${p.original} -> ${p.replacement}`);
      continue;
    }

    patches.sort((a, b) => b.start - a.start);
    let code = source;
    for (const p of patches) {
      console.log(`   * [${p.id}] offset ${p.start}: ${p.original} -> ${p.replacement}`);
      code = code.slice(0, p.start) + p.replacement + code.slice(p.end);
    }

    parse(code, { ecmaVersion: "latest", sourceType: "module" });
    fs.writeFileSync(bundle.path, code, "utf-8");
    console.log(`   [ok] ${patches.length} gates patched`);
  }

  if (authCandidates > 0) {
    console.log(`   [i] ${authCandidates} auth candidate chunk(s) scanned`);
  }
  for (const name of platforms) {
    if (gatePlatforms.has(name)) continue;
    console.log(`  [x] ${name}: no plugin auth gate found`);
    failed++;
  }
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) runCli(main);

module.exports = {
  AUTH_GATE_MARKER,
  collectPatches,
  findOpenAiAuthGatePatches,
  hasClosedAuthGate,
};
