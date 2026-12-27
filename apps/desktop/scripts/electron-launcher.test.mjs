import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";

import { assert, it } from "vite-plus/test";

import { devAppPattern } from "./dev-app-cleanup.ts";
import { parseAppleDevelopmentIdentity, resolveMacCodeSignSteps } from "./electron-launcher.mjs";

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
