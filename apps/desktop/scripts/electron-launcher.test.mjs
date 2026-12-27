import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import { devAppPattern } from "./dev-app-cleanup.ts";
import {
  matchesLauncherMetadata,
  parseAppleDevelopmentIdentity,
  refreshLauncherScriptAndMetadata,
  resolveMacCodeSigningIdentity,
  resolveMacCodeSignSteps,
} from "./electron-launcher.mjs";

it
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native pgrep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")
  .each([
    "/tmp/t3-feature.one/apps/desktop",
    "/tmp/t3-feature.one [two](three)+?^${four}|back\\slash*/apps/desktop",
  ])("dev cleanup matches only the literal root argument: %s", async (desktopDir) => {
  const pattern = devAppPattern(desktopDir);
  const flag = `--t3code-dev-root=${desktopDir}`;
  const argvCases = [
    [flag],
    [flag, "main.cjs"],
    [flag.replace(".one", "Xone")],
    [`${flag}-two`],
    [`prefix${flag}`],
    [`--t3code-dev-root=/other${desktopDir}`],
  ];
  const children = [];
  try {
    for (const args of argvCases) {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.send('ready'); setInterval(() => {}, 1000)", "--", ...args],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      children.push(child);
      await Promise.race([
        NodeEvents.once(child, "message"),
        NodeEvents.once(child, "exit").then(() => {
          throw new Error("Fixture exited before readiness");
        }),
      ]);
    }
    // Use the native ERE engine, but never execute the launcher's signal-producing command.
    const result = NodeChildProcess.spawnSync(
      "pgrep",
      ["-P", String(process.pid), "-f", "--", pattern],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const matches = result.stdout.trim().split(/\s+/).map(Number);
    assert.sameMembers(
      matches,
      children.slice(0, 2).map((child) => child.pid),
    );
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = NodeEvents.once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }),
    );
  }
});

it("picks the first valid Apple Development signing identity from security output", () => {
  const output = [
    '  1) 1111111111111111111111111111111111111111 "Developer ID Application: Example Corp (TEAM123456)"',
    '  2) 2222222222222222222222222222222222222222 "Apple Development: dev@example.com (KEY1234567)" (CSSMERR_TP_CERT_EXPIRED)',
    '  3) 3333333333333333333333333333333333333333 "Apple Development: dev@example.com (KEY7654321)"',
    "     3 valid identities found",
  ].join("\n");

  assert.equal(parseAppleDevelopmentIdentity(output), "3333333333333333333333333333333333333333");
  assert.equal(parseAppleDevelopmentIdentity("     0 valid identities found\n"), null);
});

it("signs the dev Electron binary with the bundle identifier and reseals the app bundle", () => {
  const appPath = "/tmp/T3 Code (Dev).app";
  const electronPath = "/tmp/T3 Code (Dev).app/Contents/MacOS/Electron";

  assert.deepEqual(
    resolveMacCodeSignSteps(appPath, {
      identity: "3333333333333333333333333333333333333333",
      runtimeElectronBinaryPath: electronPath,
      appBundleId: "com.t3tools.t3code.dev.t3code",
    }),
    [
      [
        "--force",
        "--deep",
        "--sign",
        "3333333333333333333333333333333333333333",
        "--timestamp=none",
        appPath,
      ],
      [
        "--force",
        "--sign",
        "3333333333333333333333333333333333333333",
        "--identifier",
        "com.t3tools.t3code.dev.t3code",
        "--timestamp=none",
        electronPath,
      ],
      [
        "--force",
        "--sign",
        "3333333333333333333333333333333333333333",
        "--timestamp=none",
        appPath,
      ],
    ],
  );

  assert.deepEqual(resolveMacCodeSignSteps(appPath, { identity: "-" }), [
    ["--force", "--deep", "--sign", "-", "--timestamp=none", appPath],
  ]);
});

it("keeps non-dev and --use-mock-keychain launches ad-hoc without querying security", () => {
  let queried = 0;
  const findIdentities = () => {
    queried += 1;
    return '  1) 3333333333333333333333333333333333333333 "Apple Development: dev@example.com (KEY7654321)"\n';
  };

  assert.equal(
    resolveMacCodeSigningIdentity({
      development: false,
      args: [],
      env: {},
      findIdentities,
    }),
    "-",
  );
  assert.equal(
    resolveMacCodeSigningIdentity({
      development: true,
      args: ["--use-mock-keychain"],
      env: {},
      findIdentities,
    }),
    "-",
  );
  assert.equal(
    resolveMacCodeSigningIdentity({
      development: true,
      args: [],
      env: { T3CODE_DESKTOP_EXTRA_ELECTRON_ARGS: "--foo --use-mock-keychain" },
      findIdentities,
    }),
    "-",
  );
  assert.equal(queried, 0);

  assert.equal(
    resolveMacCodeSigningIdentity({
      development: true,
      args: [],
      env: {},
      findIdentities,
    }),
    "3333333333333333333333333333333333333333",
  );
  assert.equal(queried, 1);
});

it("matches cached metadata after an ad-hoc fallback until requestedSigningIdentity changes", () => {
  const expected = {
    launcherVersion: 23,
    sourceAppBundlePath: "/tmp/Electron.app",
    sourceAppMtimeMs: 100,
    iconMtimeMs: 200,
    appBundleId: "com.t3tools.t3code.dev.t3code",
    appProtocolSchemes: ["t3code-dev"],
    requestedSigningIdentity: "3333333333333333333333333333333333333333",
  };

  assert.equal(
    matchesLauncherMetadata({ ...expected, appliedSigningIdentity: "-" }, expected),
    true,
  );
  assert.equal(
    matchesLauncherMetadata(
      { ...expected, appliedSigningIdentity: "3333333333333333333333333333333333333333" },
      expected,
    ),
    true,
  );
  assert.equal(
    matchesLauncherMetadata(
      {
        ...expected,
        requestedSigningIdentity: "4444444444444444444444444444444444444444",
        appliedSigningIdentity: "-",
      },
      expected,
    ),
    false,
  );
  assert.equal(matchesLauncherMetadata(expected, expected), false);
});

it("invalidates metadata before rewriting the launcher script and only rewrites it after signing succeeds", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-launcher-meta-"));
  const scriptPath = NodePath.join(dir, "Launcher");
  const metadataPath = NodePath.join(dir, "metadata.json");
  const expectedMetadata = {
    launcherVersion: 23,
    sourceAppBundlePath: "/tmp/Electron.app",
    sourceAppMtimeMs: 100,
    iconMtimeMs: 200,
    appBundleId: "com.t3tools.t3code.dev.t3code",
    appProtocolSchemes: ["t3code-dev"],
    requestedSigningIdentity: "3333333333333333333333333333333333333333",
  };

  try {
    NodeFS.writeFileSync(scriptPath, "#!/bin/sh\nold\n");
    NodeFS.writeFileSync(
      metadataPath,
      JSON.stringify({ ...expectedMetadata, appliedSigningIdentity: "-" }),
    );

    let signCalls = 0;
    assert.equal(
      refreshLauncherScriptAndMetadata({
        targetBinaryPath: scriptPath,
        script: "#!/bin/sh\nold\n",
        metadataPath,
        expectedMetadata,
        sign: () => {
          signCalls += 1;
          return "-";
        },
      }),
      false,
    );
    assert.equal(signCalls, 0);
    assert.equal(NodeFS.existsSync(metadataPath), true);

    assert.throws(() =>
      refreshLauncherScriptAndMetadata({
        targetBinaryPath: scriptPath,
        script: "#!/bin/sh\nnew\n",
        metadataPath,
        expectedMetadata,
        sign: () => {
          assert.equal(NodeFS.existsSync(metadataPath), false);
          throw new Error("codesign failed");
        },
      }),
    );
    assert.equal(NodeFS.existsSync(metadataPath), false);
    assert.equal(NodeFS.readFileSync(scriptPath, "utf8"), "#!/bin/sh\nnew\n");

    assert.equal(
      refreshLauncherScriptAndMetadata({
        targetBinaryPath: scriptPath,
        script: "#!/bin/sh\nnewer\n",
        metadataPath,
        expectedMetadata,
        sign: () => {
          assert.equal(NodeFS.existsSync(metadataPath), false);
          return "-";
        },
      }),
      true,
    );
    assert.deepEqual(JSON.parse(NodeFS.readFileSync(metadataPath, "utf8")), {
      ...expectedMetadata,
      appliedSigningIdentity: "-",
    });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
