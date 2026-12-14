const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  applyFrontendAndIntegrity,
  assertWindowsPortableRuntime,
  computeAsarHeaderHash,
  createDmg,
  ensureWindowsPortableLauncher,
  findStaleAsarHashes,
  isRetryableHdiutilError,
  keepUpstreamCodex,
  overlayPatchedExternalResources,
  packPatchedWebviewAsar,
  patchWindowsAsarIntegrity,
  readAsarIntegrityDict,
  updateAsarIntegrity,
  verifyAsarIntegrityDict,
  verifyMacAsarIntegrity,
} = require("./build-from-upstream");
const { asarHeaderHasPath, readAsarHeader } = require("./asar-util");
const {
  getCodexBinarySource,
  getCometixCodexPackageSpec,
} = require("./codex-binary-policy");

function createTemporaryOutput(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-dmg-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    dmgPath: path.join(directory, "Codex.dmg"),
  };
}

test("识别 hdiutil 的瞬态资源占用错误", () => {
  assert.equal(isRetryableHdiutilError({ stderr: Buffer.from("hdiutil: create failed - Resource busy") }), true);
  assert.equal(isRetryableHdiutilError(new Error("Resource temporarily unavailable")), true);
  assert.equal(isRetryableHdiutilError(new Error("No space left on device")), false);
});

test("DMG 创建遇到资源占用时清理残留并退避重试", (t) => {
  const { directory, dmgPath } = createTemporaryOutput(t);
  const delays = [];
  let calls = 0;

  createDmg(directory, dmgPath, {
    attempts: 3,
    retryDelayMs: 10,
    log: () => {},
    wait: (delay) => delays.push(delay),
    run: (command, args) => {
      calls++;
      assert.equal(command, "hdiutil");
      assert.equal(args.at(-1), dmgPath);
      assert.equal(fs.existsSync(dmgPath), false);
      if (calls < 3) {
        fs.writeFileSync(dmgPath, "partial");
        const error = new Error("Command failed");
        error.stderr = Buffer.from("hdiutil: create failed - Resource busy");
        throw error;
      }
      fs.writeFileSync(dmgPath, "complete");
    },
  });

  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20]);
  assert.equal(fs.readFileSync(dmgPath, "utf8"), "complete");
});

test("DMG 创建遇到确定性错误时立即失败", (t) => {
  const { directory, dmgPath } = createTemporaryOutput(t);
  let calls = 0;

  assert.throws(
    () => createDmg(directory, dmgPath, {
      attempts: 3,
      log: () => {},
      wait: () => assert.fail("不应等待重试"),
      run: () => {
        calls++;
        throw new Error("No space left on device");
      },
    }),
    /No space left on device/
  );
  assert.equal(calls, 1);
});

test("Windows Owl runtime 修补 ChatGPT.exe 中的 ASAR 哈希", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-owl-integrity-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const resourcesDir = path.join(directory, "resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(directory, "owl-shell-runtime.json"), "{}");
  fs.writeFileSync(path.join(resourcesDir, "owl-electron-app.json"), "{}");

  const oldHash = "a".repeat(64);
  const newHash = "b".repeat(64);
  const chatGptExe = path.join(directory, "ChatGPT.exe");
  const codexExe = path.join(directory, "Codex.exe");
  fs.writeFileSync(chatGptExe, `prefix:${oldHash}:suffix`);
  fs.writeFileSync(codexExe, "launcher-without-integrity-hash");

  assert.equal(
    patchWindowsAsarIntegrity(directory, [{ name: "app.asar", oldHash, newHash }]),
    chatGptExe,
  );
  assert.equal(fs.readFileSync(chatGptExe, "utf8"), `prefix:${newHash}:suffix`);
  assert.equal(fs.readFileSync(codexExe, "utf8"), "launcher-without-integrity-hash");
});

test("Windows exe 同时内嵌 app.asar 与 webview.asar 哈希时逐组替换", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-multi-integrity-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const appOld = "1".repeat(64);
  const appNew = "2".repeat(64);
  const webviewOld = "3".repeat(64);
  const webviewNew = "4".repeat(64);
  const exePath = path.join(directory, "Codex.exe");
  fs.writeFileSync(exePath, `h1=${appOld}\nh2=${webviewOld}\n`);

  patchWindowsAsarIntegrity(directory, [
    { name: "app.asar", oldHash: appOld, newHash: appNew },
    { name: "webview.asar", oldHash: webviewOld, newHash: webviewNew },
  ]);

  const content = fs.readFileSync(exePath, "utf8");
  assert.equal(content, `h1=${appNew}\nh2=${webviewNew}\n`);
  assert.doesNotMatch(content, new RegExp(appOld));
  assert.doesNotMatch(content, new RegExp(webviewOld));
});

test("Windows exe 未内嵌某组哈希时只提示不失败", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-missing-integrity-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const appOld = "5".repeat(64);
  const exePath = path.join(directory, "Codex.exe");
  fs.writeFileSync(exePath, `only=${appOld}`);

  const messages = [];
  patchWindowsAsarIntegrity(
    directory,
    [
      { name: "app.asar", oldHash: appOld, newHash: "6".repeat(64) },
      { name: "webview.asar", oldHash: "7".repeat(64), newHash: "8".repeat(64) },
    ],
    { log: (message) => messages.push(message) },
  );

  assert.equal(fs.readFileSync(exePath, "utf8"), `only=${"6".repeat(64)}`);
  assert.ok(messages.some((message) => message.includes("[!] webview.asar: old hash not embedded")));
});

test("替换后仍残留旧哈希时明确失败", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-stale-integrity-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  // 合成场景：exe 里是 X；webview 组先处理（旧哈希 Y 不在 exe），
  // 随后 app 组把 X 写成 Y，于是 webview 的旧哈希仍然残留。
  const x = "9".repeat(64);
  const y = "a".repeat(64);
  const exePath = path.join(directory, "Codex.exe");
  fs.writeFileSync(exePath, `hash=${x}`);

  assert.throws(
    () => patchWindowsAsarIntegrity(directory, [
      { name: "webview.asar", oldHash: y, newHash: "b".repeat(64) },
      { name: "app.asar", oldHash: x, newHash: y },
    ]),
    /ASAR integrity hashes still embedded: Codex\.exe:webview\.asar/,
  );
});

test("残留哈希判定是纯函数，忽略新旧一致的分组", () => {
  const same = "c".repeat(64);
  const old = "d".repeat(64);
  const fresh = "e".repeat(64);
  const executables = [
    { name: "ChatGPT.exe", buffer: Buffer.from(`a=${same};b=${old}`) },
    { name: "Codex.exe", buffer: Buffer.from("no hash here") },
  ];

  assert.deepEqual(
    findStaleAsarHashes(executables, [
      { name: "app.asar", oldHash: same, newHash: same },
      { name: "webview.asar", oldHash: old, newHash: fresh },
    ]),
    ["ChatGPT.exe:webview.asar"],
  );
});

test("Windows Owl 便携包使用真实 runtime 覆盖 MSIX 启动存根", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-owl-launcher-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const resourcesDir = path.join(directory, "resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(directory, "owl-shell-runtime.json"), "{}");
  fs.writeFileSync(path.join(resourcesDir, "owl-electron-app.json"), "{}");
  fs.writeFileSync(path.join(directory, "ChatGPT.exe"), "owl-runtime");
  fs.writeFileSync(path.join(directory, "Codex.exe"), "msix-stub");

  assert.equal(
    ensureWindowsPortableLauncher(directory),
    path.join(directory, "Codex.exe"),
  );
  assert.equal(fs.readFileSync(path.join(directory, "Codex.exe"), "utf8"), "owl-runtime");
});

test("Windows Owl 便携构建拒绝依赖 MSIX 身份的清单", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-owl-manifest-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const manifestPath = path.join(directory, "package.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ codexWindowsAppContainedCore: "1" }));
  assert.throws(() => assertWindowsPortableRuntime(directory), /MSIX package identity/);

  fs.writeFileSync(manifestPath, JSON.stringify({ codexWindowsAppContainedCore: "0" }));
  assert.equal(assertWindowsPortableRuntime(directory).codexWindowsAppContainedCore, "0");
});

test("macOS 和 Windows 保留上游 CLI，Linux 使用平台替换包", () => {
  assert.equal(getCodexBinarySource("mac-arm64"), "upstream");
  assert.equal(getCodexBinarySource("mac-x64"), "upstream");
  assert.equal(getCodexBinarySource("win"), "upstream");
  assert.equal(getCodexBinarySource("linux-x64"), "cometix");
  assert.equal(getCodexBinarySource("linux-arm64"), "cometix");
  assert.throws(() => getCodexBinarySource("freebsd-x64"), /Unsupported Codex binary platform/);
});

test("Cometix 平台包使用架构 dist-tag 而不是拼接主包版本", () => {
  const distTags = {
    latest: "0.144.4-cometix",
    "linux-x64": "0.144.3-cometix-linux-x64",
    "linux-arm64": "0.144.4-cometix-linux-arm64",
  };

  assert.equal(
    getCometixCodexPackageSpec("linux-x64", distTags),
    "@cometix/codex@0.144.3-cometix-linux-x64",
  );
  assert.equal(
    getCometixCodexPackageSpec("linux-arm64", distTags),
    "@cometix/codex@0.144.4-cometix-linux-arm64",
  );
  assert.throws(
    () => getCometixCodexPackageSpec("linux-x64", { latest: distTags.latest }),
    /Missing @cometix\/codex dist-tag/,
  );
});

test("保留上游 CLI 时不会改写二进制", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cli-policy-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const codexPath = path.join(directory, "codex");
  const original = Buffer.from("upstream-cli-same-release");
  fs.writeFileSync(codexPath, original);

  assert.equal(keepUpstreamCodex("mac-arm64", directory, "codex"), codexPath);
  assert.deepEqual(fs.readFileSync(codexPath), original);
  assert.throws(
    () => keepUpstreamCodex("linux-x64", directory, "codex"),
    /cannot use a replacement CLI/,
  );
});

test("直打包流程覆盖 ASAR 外的插件与 CUA 补丁", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-external-overlay-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const platformDir = path.join(directory, "platform");
  const resourcesDir = path.join(directory, "resources");
  for (const relativePath of [
    path.join("plugins", "browser-service.mjs"),
    path.join("cua_node", "runtime.js"),
  ]) {
    fs.mkdirSync(path.dirname(path.join(platformDir, relativePath)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(resourcesDir, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(platformDir, relativePath), `patched:${relativePath}`);
    fs.writeFileSync(path.join(resourcesDir, relativePath), `upstream:${relativePath}`);
  }
  fs.writeFileSync(path.join(resourcesDir, "unrelated.txt"), "keep");

  assert.equal(overlayPatchedExternalResources(platformDir, resourcesDir), 2);
  assert.equal(
    fs.readFileSync(path.join(resourcesDir, "plugins", "browser-service.mjs"), "utf8"),
    `patched:${path.join("plugins", "browser-service.mjs")}`,
  );
  assert.equal(
    fs.readFileSync(path.join(resourcesDir, "cua_node", "runtime.js"), "utf8"),
    `patched:${path.join("cua_node", "runtime.js")}`,
  );
  assert.equal(fs.readFileSync(path.join(resourcesDir, "unrelated.txt"), "utf8"), "keep");
});

/** 用 @electron/asar 打一个真实的 asar 包，返回路径。 */
async function packFixtureAsar(t, files, name = "fixture") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `codex-asar-${name}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, "content", relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const asarPath = path.join(root, `${name}.asar`);
  await require("@electron/asar").createPackage(path.join(root, "content"), asarPath);
  return asarPath;
}

test("header 哈希只读文件头，与整文件读取的算法一致", async (t) => {
  const asarPath = await packFixtureAsar(t, { "index.html": "<html></html>", "assets/a.js": "1" });

  // 旧实现：整文件读取后切固定偏移。
  const crypto = require("crypto");
  const buffer = fs.readFileSync(asarPath);
  const headerSize = buffer.readUInt32LE(12);
  const legacy = crypto
    .createHash("sha256")
    .update(buffer.slice(16, 16 + headerSize))
    .digest("hex");

  assert.equal(computeAsarHeaderHash(asarPath), legacy);
});

test("webview.asar header 里能看到 webview/index.html", async (t) => {
  const asarPath = await packFixtureAsar(
    t,
    { "webview/index.html": "<html></html>", "webview/assets/async/1.js": "1" },
    "webview",
  );
  const header = readAsarHeader(asarPath);

  assert.equal(asarHeaderHasPath(header, "webview/index.html"), true);
  assert.equal(asarHeaderHasPath(header, "webview/assets/async/1.js"), true);
  assert.equal(asarHeaderHasPath(header, "webview/missing.html"), false);
});

test("用补丁后的 _webview 覆盖产物里的 webview.asar 并返回新旧哈希", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-webview-pack-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const platformDir = path.join(root, "platform");
  fs.mkdirSync(path.join(platformDir, "_webview", "webview", "assets", "async"), { recursive: true });
  fs.writeFileSync(path.join(platformDir, "_webview", "webview", "index.html"), "<html>patched</html>");
  fs.writeFileSync(path.join(platformDir, "_webview", "webview", "assets", "async", "1.js"), "// patched");

  const resourcesDir = path.join(root, "Resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  const upstream = await packFixtureAsar(t, { "webview/index.html": "<html>upstream</html>" }, "upstream");
  fs.copyFileSync(upstream, path.join(resourcesDir, "webview.asar"));

  const result = packPatchedWebviewAsar(platformDir, resourcesDir, { log: () => {} });

  assert.equal(result.asarPath, path.join(resourcesDir, "webview.asar"));
  assert.equal(result.oldHash, computeAsarHeaderHash(upstream));
  assert.notEqual(result.newHash, result.oldHash);
  assert.equal(result.newHash, computeAsarHeaderHash(result.asarPath));
  assert.equal(asarHeaderHasPath(readAsarHeader(result.asarPath), "webview/index.html"), true);
});

test("上游有 webview.asar 但缺少 _webview 时直接失败", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-webview-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const platformDir = path.join(root, "platform");
  const resourcesDir = path.join(root, "Resources");
  fs.mkdirSync(platformDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, "webview.asar"), "not-a-real-asar");

  assert.throws(
    () => packPatchedWebviewAsar(platformDir, resourcesDir, { log: () => {} }),
    /webview\.asar present but .*webview[\\/]index\.html is missing/,
  );
});

test("上游仍把前端放在 app.asar 内时跳过 webview.asar", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-webview-legacy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const platformDir = path.join(root, "platform");
  const resourcesDir = path.join(root, "Resources");
  fs.mkdirSync(platformDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  assert.equal(packPatchedWebviewAsar(platformDir, resourcesDir, { log: () => {} }), null);
  assert.equal(fs.existsSync(path.join(resourcesDir, "webview.asar")), false);
});

test("Info.plist 完整性自检逐条复算 Resources/*.asar", () => {
  const dict = {
    "Resources/app.asar": { hash: "aa", algorithm: "SHA256" },
    "Resources/webview.asar": { hash: "bb", algorithm: "SHA256" },
    "SomeOtherKey": { hash: "cc" },
  };
  const computeHash = (asarPath) =>
    asarPath.endsWith("webview.asar") ? "bb" : "aa";

  assert.deepEqual(
    verifyAsarIntegrityDict(dict, "/res", { computeHash, exists: () => true }),
    ["Resources/app.asar", "Resources/webview.asar"],
  );
  assert.throws(
    () => verifyAsarIntegrityDict(dict, "/res", { computeHash: () => "zz", exists: () => true }),
    /Resources\/app\.asar: hash mismatch/,
  );
  assert.throws(
    () => verifyAsarIntegrityDict(dict, "/res", { computeHash, exists: () => false }),
    /file missing/,
  );
  // 字典里没有 asar 条目时无需校验（旧版/未启用完整性）：返回空数组而不是失败。
  assert.deepEqual(
    verifyAsarIntegrityDict({ other: {} }, "/res", { computeHash, exists: () => true }),
    [],
  );
});

test("updateAsarIntegrity 转义条目名，并在条目不存在时跳过", async (t) => {
  const asarPath = await packFixtureAsar(t, { "index.html": "" }, "plist");
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    // 只有 app.asar 条目存在；webview.asar 用 -extract 探测时报错。
    if (args[0] === "-extract" && args[1].includes("webview")) throw new Error("missing");
    return "";
  };

  assert.equal(updateAsarIntegrity(asarPath, "/tmp/Info.plist", "webview.asar", { run, log: () => {} }), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ["plutil", "-extract", "ElectronAsarIntegrity.Resources/webview\\.asar"]);

  assert.equal(updateAsarIntegrity(asarPath, "/tmp/Info.plist", "app.asar", { run, log: () => {} }), true);
  const replaces = calls.filter((call) => call[1] === "-replace");
  assert.deepEqual(
    replaces.map((call) => call[2]),
    [
      "ElectronAsarIntegrity.Resources/app\\.asar.hash",
      "ElectronAsarIntegrity.Resources/app\\.asar.algorithm",
    ],
  );
  assert.equal(replaces[0][4], computeAsarHeaderHash(asarPath));
});

test("macOS 完整性自检读到字典后逐条校验", () => {
  const calls = [];
  const run = (command, args) => {
    calls.push(args[1]);
    return JSON.stringify({ "Resources/app.asar": { hash: "aa", algorithm: "SHA256" } });
  };

  assert.deepEqual(
    verifyMacAsarIntegrity("/tmp/Info.plist", "/res", {
      run,
      log: () => {},
      computeHash: () => "aa",
      exists: () => true,
    }),
    ["Resources/app.asar"],
  );
  assert.deepEqual(calls, ["ElectronAsarIntegrity"]);

  assert.deepEqual(
    readAsarIntegrityDict("/tmp/Info.plist", { run }),
    { "Resources/app.asar": { hash: "aa", algorithm: "SHA256" } },
  );
});

test("完整性字典缺失时跳过校验而不是失败", () => {
  const logs = [];
  const run = () => {
    throw new Error("key does not exist");
  };

  assert.equal(readAsarIntegrityDict("/tmp/Info.plist", { run }), null);
  assert.deepEqual(
    verifyMacAsarIntegrity("/tmp/Info.plist", "/res", {
      run,
      log: (message) => logs.push(message),
    }),
    [],
  );
  assert.ok(logs.some((message) => message.includes("skip ASAR integrity verification")));

  // 字典存在但没有 asar 条目：同样只提示。
  assert.deepEqual(verifyAsarIntegrityDict({ other: {} }, "/res"), []);
});

test("header 哈希对截断或异常 header 直接报错", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-asar-truncated-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const tiny = path.join(directory, "tiny.asar");
  fs.writeFileSync(tiny, Buffer.from("12345678"));
  assert.throws(() => computeAsarHeaderHash(tiny), /asar header truncated/);

  const huge = path.join(directory, "huge.asar");
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32LE(100 * 1024 * 1024, 12); // 超过 64MB 上限
  fs.writeFileSync(huge, buffer);
  assert.throws(() => computeAsarHeaderHash(huge), /asar header size invalid/);
});

/**
 * 造一个用于「前端拆分 + 完整性」步骤的产物目录。
 * 真实打 asar（校验 header），只把 plutil 换成假实现。
 */
async function createFrontendIntegrityFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-frontend-integrity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const platformDir = path.join(root, "platform");
  fs.mkdirSync(path.join(platformDir, "_webview", "webview", "assets"), { recursive: true });
  fs.writeFileSync(path.join(platformDir, "_webview", "webview", "index.html"), "<html>patched</html>");
  fs.writeFileSync(path.join(platformDir, "_webview", "webview", "assets", "app.js"), "// patched");

  const resourcesDir = path.join(root, "Resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  const appAsar = await packFixtureAsar(t, { "package.json": "{}" }, "app");
  fs.copyFileSync(appAsar, path.join(resourcesDir, "app.asar"));
  const upstreamWebview = await packFixtureAsar(t, { "webview/index.html": "<html>upstream</html>" }, "upstream-webview");
  fs.copyFileSync(upstreamWebview, path.join(resourcesDir, "webview.asar"));
  fs.writeFileSync(path.join(root, "Info.plist"), "<plist/>");

  return { root, platformDir, resourcesDir, infoPlistPath: path.join(root, "Info.plist") };
}

test("mac 步骤：重打包 webview、更新两条完整性条目并复算校验", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);
  const appAsarPath = path.join(fixture.resourcesDir, "app.asar");
  const webviewAsarPath = path.join(fixture.resourcesDir, "webview.asar");
  const calls = [];

  const run = (command, args) => {
    calls.push(args);
    if (args[0] === "-extract" && args[1] === "ElectronAsarIntegrity") {
      return JSON.stringify({
        "Resources/app.asar": { hash: computeAsarHeaderHash(appAsarPath), algorithm: "SHA256" },
        "Resources/webview.asar": { hash: computeAsarHeaderHash(webviewAsarPath), algorithm: "SHA256" },
      });
    }
    return "";
  };

  const result = applyFrontendAndIntegrity(
    {
      target: "mac",
      platformDir: fixture.platformDir,
      resourcesDir: fixture.resourcesDir,
      appAsarPath,
      infoPlistPath: fixture.infoPlistPath,
    },
    { run, log: () => {} },
  );

  assert.equal(result.webview.asarPath, webviewAsarPath);
  assert.equal(asarHeaderHasPath(readAsarHeader(webviewAsarPath), "webview/index.html"), true);

  const replacedKeys = calls.filter((args) => args[0] === "-replace").map((args) => args[1]);
  assert.deepEqual(replacedKeys, [
    "ElectronAsarIntegrity.Resources/app\\.asar.hash",
    "ElectronAsarIntegrity.Resources/app\\.asar.algorithm",
    "ElectronAsarIntegrity.Resources/webview\\.asar.hash",
    "ElectronAsarIntegrity.Resources/webview\\.asar.algorithm",
  ]);
  // 复算校验必须发生在最后一次更新之后（dump 整个字典）。
  const lastReplace = calls.findLastIndex((args) => args[0] === "-replace");
  const lastDump = calls.findLastIndex((args) => args[1] === "ElectronAsarIntegrity");
  assert.ok(lastDump > lastReplace, "复算校验没有在更新之后执行");
});

test("mac 步骤：没有 ElectronAsarIntegrity 字典时跳过更新", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);
  const calls = [];
  const run = (command, args) => {
    calls.push(args);
    if (args[0] === "-extract" && args[1] === "ElectronAsarIntegrity") {
      throw new Error("key does not exist");
    }
    return "";
  };

  const result = applyFrontendAndIntegrity(
    {
      target: "mac",
      platformDir: fixture.platformDir,
      resourcesDir: fixture.resourcesDir,
      appAsarPath: path.join(fixture.resourcesDir, "app.asar"),
      infoPlistPath: fixture.infoPlistPath,
    },
    { run, log: () => {} },
  );

  assert.equal(result.webview.asarPath, path.join(fixture.resourcesDir, "webview.asar"));
  assert.equal(calls.filter((args) => args[0] === "-replace").length, 0);
});

test("mac 步骤：字典存在但缺 app.asar 条目时失败", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);
  const run = (command, args) => {
    if (args[0] === "-extract" && args[1] === "ElectronAsarIntegrity") {
      return JSON.stringify({ "Resources/webview.asar": { hash: "bb" } });
    }
    if (args[0] === "-extract" && args[1].includes("app\\.asar")) throw new Error("missing key");
    return "";
  };

  assert.throws(
    () => applyFrontendAndIntegrity(
      {
        target: "mac",
        platformDir: fixture.platformDir,
        resourcesDir: fixture.resourcesDir,
        appAsarPath: path.join(fixture.resourcesDir, "app.asar"),
        infoPlistPath: fixture.infoPlistPath,
      },
      { run, log: () => {} },
    ),
    /no Resources\/app\.asar entry/,
  );
});

test("win 步骤缺少 appHashes 时显式失败而不是静默跳过", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);

  assert.throws(
    () => applyFrontendAndIntegrity(
      {
        target: "win",
        platformDir: fixture.platformDir,
        resourcesDir: fixture.resourcesDir,
        appAsarPath: path.join(fixture.resourcesDir, "app.asar"),
        appDir: fixture.root,
      },
      { log: () => {} },
    ),
    /win requires appDir and appHashes/,
  );
});

test("未知 target 直接拒绝，不靠 path.join 的 TypeError", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);

  assert.throws(
    () => applyFrontendAndIntegrity(
      {
        target: "linux",
        platformDir: fixture.platformDir,
        resourcesDir: fixture.resourcesDir,
        appAsarPath: path.join(fixture.resourcesDir, "app.asar"),
      },
      { log: () => {} },
    ),
    /unknown target linux/,
  );
});

test("mac 步骤：上游没有 webview.asar 完整性条目时失败", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);
  const run = (command, args) => {
    if (args[0] === "-extract" && args[1].includes("webview")) throw new Error("missing key");
    if (args[0] === "-extract") return JSON.stringify({ "Resources/app.asar": { hash: "aa" } });
    return "";
  };

  assert.throws(
    () => applyFrontendAndIntegrity(
      {
        target: "mac",
        platformDir: fixture.platformDir,
        resourcesDir: fixture.resourcesDir,
        appAsarPath: path.join(fixture.resourcesDir, "app.asar"),
        infoPlistPath: fixture.infoPlistPath,
      },
      { run, log: () => {} },
    ),
    /no Resources\/webview\.asar entry/,
  );
});

test("win 步骤：重打包 webview 并同时替换 app/webview 两组旧哈希", async (t) => {
  const fixture = await createFrontendIntegrityFixture(t);
  const appAsarPath = path.join(fixture.resourcesDir, "app.asar");
  const webviewAsarPath = path.join(fixture.resourcesDir, "webview.asar");
  const oldAppHash = computeAsarHeaderHash(appAsarPath);
  const oldWebviewHash = computeAsarHeaderHash(webviewAsarPath);

  // 模拟 buildWin 里重新打包 app.asar 之后的重打包结果。
  const repacked = await packFixtureAsar(t, { "package.json": "{\"v\":2}" }, "app-repacked");
  fs.copyFileSync(repacked, appAsarPath);
  const newAppHash = computeAsarHeaderHash(appAsarPath);
  assert.notEqual(oldAppHash, newAppHash);

  const appDir = path.join(fixture.root, "app");
  fs.mkdirSync(appDir, { recursive: true });
  const exePath = path.join(appDir, "Codex.exe");
  fs.writeFileSync(exePath, `a=${oldAppHash};b=${oldWebviewHash}`);

  const result = applyFrontendAndIntegrity(
    {
      target: "win",
      platformDir: fixture.platformDir,
      resourcesDir: fixture.resourcesDir,
      appAsarPath,
      appDir,
      appHashes: { oldHash: oldAppHash, newHash: newAppHash },
    },
    { log: () => {} },
  );

  assert.equal(result.webview.asarPath, webviewAsarPath);
  const content = fs.readFileSync(exePath, "utf8");
  assert.doesNotMatch(content, new RegExp(oldAppHash));
  assert.doesNotMatch(content, new RegExp(oldWebviewHash));
  assert.match(content, new RegExp(result.webview.newHash));
});

test("两个 build 函数都接线到共享步骤与 dev 链接清理（只防调用文本被删，防不住被注释或条件包住）", () => {
  // 结构性护栏：用「下一个顶层 `\nfunction `」定界，锚点缺失直接失败，
  // 避免 indexOf 返回 -1 时 slice 扩到文件末尾导致空测通过。
  const source = fs.readFileSync(path.join(__dirname, "build-from-upstream.js"), "utf8");

  function sliceFunction(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `找不到 ${name} 的定义`);
    const next = source.indexOf("\nfunction ", start + 1);
    const body = next >= 0 ? source.slice(start, next) : source.slice(start);
    assert.ok(body.includes(`function ${name}(`), `${name} 切片异常`);
    assert.ok(body.length > 200, `${name} 切片过短，可能锚点错了`);
    return body;
  }

  for (const name of ["buildMac", "buildWin"]) {
    const body = sliceFunction(name);
    assert.match(body, /removeDevWebviewLink\(/, `${name} 必须清理 dev webview 链接`);
    assert.match(body, /applyFrontendAndIntegrity\(/, `${name} 必须走共享的前端+完整性步骤`);
  }
});
