#!/usr/bin/env node
/**
 * Post-build patch: make new local conversations honor the active workspace root.
 *
 * Upstream bundle behavior:
 *   a?.workspaceRoots ?? n.workspaceRoots ?? [`~`]
 *
 * If the composer context misses workspaceRoots, `[`~`]` is treated as a
 * projectless conversation and the app creates/uses ~/Documents/Codex.  The
 * desktop project picker already updates the active-workspace-roots query, so
 * this patch uses that query as the local-only fallback before falling back to
 * projectless.
 * 26.803 起上游会把 active-workspace-roots 解析结果写入提交上下文；检测到
 * 这条完整链路时不再重复注入旧补丁。
 *
 * Usage:
 *   node scripts/patch-composer-workspace-root.js [platform]   # Apply patch
 *   node scripts/patch-composer-workspace-root.js --check      # Dry-run
 */
const fs = require("fs");
const path = require("path");
const { listJavaScriptFiles, relPath, resolveFrontendPlatforms, runCli, SRC_DIR, webviewAssetsDir } = require("./patch-util");

const PATCHED_MARKER = "c===`local`?(e.get(Oi)?.data?.roots??[]).filter";

const OLD_SNIPPET =
  "E=async(n,r,i,a)=>{let o=a?.workspaceRoots??n.workspaceRoots??[`~`],s=Ks(o),c=a?.hostId??v,u=C(a),{context:f,goal:h}=await T(n,c),g=MF(f,c),E=!1,D=Dn(f.imageAttachments),O=e.get(Ok),k=er(f);try{let n=await FF({hostId:c,prompt:k,projectlessPrewarmReservation:_,workspaceRoots:o}),a=n.cwd??r,l=await AF({activeCollaborationMode:t,context:f,hostId:c,scope:e,serviceTier:y}),v=await Cg({context:f,prompt:k,workspaceRoots:n.workspaceRoots,cwd:a,hostId:c,agentMode:u.agentMode,permissionProfileId:u.permissionProfileId,serviceTier:l.serviceTier,collaborationMode:l.collaborationMode,memoryPreferences:O??void 0,workspaceKind:s?`projectless`:`project`,projectlessOutputDirectory:n.projectlessOutputDirectory,projectAssignment:n.projectAssignment})";

const NEW_SNIPPET =
  "E=async(n,r,i,a)=>{let c=a?.hostId??v,o=a?.workspaceRoots??n.workspaceRoots??(c===`local`?(e.get(Oi)?.data?.roots??[]).filter(e=>e!=null&&e!==`~`):[]);o.length===0&&(o=[`~`]);let s=Ks(o),u=C(a),{context:f,goal:h}=await T(n,c),g=MF(f,c),E=!1,D=Dn(f.imageAttachments),O=e.get(Ok),k=er(f);try{let n=await FF({hostId:c,prompt:k,projectlessPrewarmReservation:_,workspaceRoots:o}),a=n.cwd??r,l=await AF({activeCollaborationMode:t,context:f,hostId:c,scope:e,serviceTier:y}),v=await Cg({context:f,prompt:k,workspaceRoots:n.workspaceRoots,cwd:a,hostId:c,agentMode:u.agentMode,permissionProfileId:u.permissionProfileId,serviceTier:l.serviceTier,collaborationMode:l.collaborationMode,memoryPreferences:O??void 0,workspaceKind:s?`projectless`:`project`,projectlessOutputDirectory:n.projectlessOutputDirectory,projectAssignment:n.projectAssignment})";

// 26.1209 的目录解析器签名：localConversationCwd / workspaceRoots / activeWorkspaceRoot / canUseProjectlessThreads。
// 命名函数与匿名回调都出现，函数体可能先做早退判断，因此只锚定参数列表与函数体开头。
const CWD_RESOLVER_RE =
  /function(?:\s+[\w$]+)?\(\{[^}]*localConversationCwd:[\w$]+[^}]*workspaceRoots:([\w$]+)[^}]*activeWorkspaceRoot:([\w$]+)[^}]*canUseProjectlessThreads:[\w$]+[^}]*\}\)\s*\{/;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasNativeWorkspaceRootPropagation(source, relatedSource = source) {
  if (
    !source.includes("active-workspace-roots") &&
    !relatedSource.includes("active-workspace-roots")
  ) {
    return false;
  }
  const match = CWD_RESOLVER_RE.exec(source);
  if (!match) return false;
  // 仅命中签名不够：函数体必须真的引用这两个参数，排除同签名的壳函数误判。
  const [, workspaceRoots, activeWorkspaceRoot] = match;
  const body = source.slice(
    match.index + match[0].length,
    match.index + match[0].length + 1200,
  );
  const token = (name) => `(?:^|[^\\w$])${escapeRegExp(name)}(?![\\w$])`;
  const usesRoots = new RegExp(`${token(workspaceRoots)}\\s*[.\\[]`).test(body);
  const usesActiveRoot = new RegExp(token(activeWorkspaceRoot)).test(body);
  return usesRoots && usesActiveRoot;
}

function getPlatforms(platform) {
  return resolveFrontendPlatforms(platform);
}

function findComposerBundles(platform) {
  const targets = [];
  for (const plat of getPlatforms(platform)) {
    const assetsDir = webviewAssetsDir(SRC_DIR, plat);
    const files = listJavaScriptFiles(assetsDir);
    // active-workspace-roots 查询可能被拆到同一平台的其他 chunk。
    const hasActiveWorkspaceRootsQuery = files.some((file) =>
      fs
        .readFileSync(path.join(assetsDir, file), "utf-8")
        .includes("active-workspace-roots"),
    );

    for (const file of files) {
      const filePath = path.join(assetsDir, file);
      const source = fs.readFileSync(filePath, "utf-8");
      if (!source.includes("workspaceRoots")) continue;
      if (
        hasNativeWorkspaceRootPropagation(
          source,
          hasActiveWorkspaceRootsQuery ? "active-workspace-roots" : "",
        )
      ) {
        targets.push({ platform: plat, path: filePath, source, native: true });
        continue;
      }
      if (
        source.includes("projectlessPrewarmReservation") &&
        (source.includes(OLD_SNIPPET) || source.includes(PATCHED_MARKER))
      ) {
        targets.push({ platform: plat, path: filePath, source });
      }
    }
  }
  return targets;
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) =>
    ["mac-arm64", "mac-x64", "win"].includes(a),
  );

  const targets = findComposerBundles(platform);
  if (targets.length === 0) {
    console.log("  [x] No matching composer bundle found");
    process.exitCode = 1;
    return;
  }

  let patched = 0;
  let failed = 0;
  for (const target of targets) {
    const label = relPath(target.path);
    if (target.native) {
      console.log(`  [ok] ${label}: upstream propagates the active workspace root`);
      continue;
    }
    if (target.source.includes(PATCHED_MARKER)) {
      console.log(`  [ok] ${label}: already patched`);
      continue;
    }

    const count = target.source.split(OLD_SNIPPET).length - 1;
    if (count !== 1) {
      console.log(`  [x] ${label}: expected 1 patch site, found ${count}`);
      failed++;
      continue;
    }

    if (isCheck) {
      console.log(`  [?] ${label}: would patch local workspace fallback`);
      patched++;
      continue;
    }

    const next = target.source.replace(OLD_SNIPPET, NEW_SNIPPET);
    fs.writeFileSync(target.path, next, "utf-8");
    console.log(`  [ok] ${label}: local workspace fallback patched`);
    patched++;
  }

  if (isCheck) {
    console.log(`  [check] ${patched} composer bundle(s) would be patched`);
  } else {
    console.log(`  [done] ${patched} composer bundle(s) patched`);
  }
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) runCli(main);

module.exports = { findComposerBundles, hasNativeWorkspaceRootPropagation };
