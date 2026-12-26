// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- standalone script with no Effect runtime: spawns the packaged app, prints progress, uses plain deadlines
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { chromium, type Browser } from "playwright-core";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 60_000;
const SMOKE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAHElEQVR4nGM0qrjDQA3ARBVTRg0aNWjUoBFsEAA9owGmYkd5nwAAAABJRU5ErkJggg==";

const resolveDesktopServerEntry = (executablePath: string, appDir?: string): string => {
  if (appDir) {
    const resolvedApp = NodePath.resolve(appDir);
    for (const candidate of [
      NodePath.join(resolvedApp, "apps/server/dist/bin.mjs"),
      NodePath.resolve(resolvedApp, "../server/dist/bin.mjs"),
    ]) {
      if (NodeFS.existsSync(candidate)) return candidate;
    }
    throw new Error(`Could not locate apps/server/dist/bin.mjs for --app ${resolvedApp}.`);
  }
  const executableDir = NodePath.dirname(NodePath.resolve(executablePath));
  // Plain Node lacks Electron's ASAR fs patch, so check the archive file itself.
  for (const archive of [
    NodePath.join(executableDir, "resources/server.asar"),
    NodePath.join(executableDir, "resources/app.asar"),
    NodePath.resolve(executableDir, "../Resources/app.asar"),
  ]) {
    if (NodeFS.existsSync(archive)) return NodePath.join(archive, "apps/server/dist/bin.mjs");
  }
  throw new Error(`Could not locate app.asar or server.asar beside ${executablePath}.`);
};

const runMailThumbnailSmoke = (executablePath: string, serverEntry: string, scratchDir: string) =>
  new Promise<void>((resolve, reject) => {
    const inputPath = NodePath.join(scratchDir, "smoke-thumb.png");
    const outputPath = NodePath.join(scratchDir, "smoke-thumb.webp");
    NodeFS.writeFileSync(inputPath, Buffer.from(SMOKE_PNG_BASE64, "base64"));
    const worker = NodeChildProcess.spawn(executablePath, [serverEntry, "__mail-thumbnail"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      worker.kill("SIGKILL");
      reject(new Error(`__mail-thumbnail timed out after ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    worker.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    worker.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once("close", (code) => {
      clearTimeout(timer);
      const replyOk = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .some((line) => {
          try {
            const parsed = JSON.parse(line) as { readonly id?: unknown; readonly status?: unknown };
            return parsed.id === 1 && parsed.status === "ok";
          } catch {
            return false;
          }
        });
      if (code !== 0 || !replyOk) {
        reject(new Error(`__mail-thumbnail exited ${code}:\n${stdout}${stderr}`));
        return;
      }
      const output = NodeFS.existsSync(outputPath)
        ? NodeFS.readFileSync(outputPath)
        : Buffer.alloc(0);
      if (
        output.byteLength < 12 ||
        output.subarray(0, 4).toString("ascii") !== "RIFF" ||
        output.subarray(8, 12).toString("ascii") !== "WEBP"
      ) {
        reject(
          new Error(`Expected a WebP thumbnail at ${outputPath} (got ${output.byteLength} bytes).`),
        );
        return;
      }
      resolve();
    });
    worker.stdin.on("error", () => {});
    worker.stdin.end(
      `${JSON.stringify({
        id: 1,
        inputPath,
        outputPath,
        maxResidentBytes: 512 * 1024 * 1024,
      })}\n`,
    );
  });

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
  );
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const t3Home = NodePath.join(home, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));

// Packaged builds turn off Electron's Node inspector fuse, so Playwright's `_electron.launch`
// (which attaches through `--inspect`) never connects. Chromium's DevTools port still works.
const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const onData = (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const onError = (error: Error) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      reject(error);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });

let step = "launching the app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
try {
  child = NodeChildProcess.spawn(
    executable,
    [
      ...(values.app ? [NodePath.resolve(values.app)] : []),
      // Linux CI runners do not allow the Chromium sandbox's user namespaces.
      "--no-sandbox",
      "--remote-debugging-port=0",
    ],
    {
      stdio: ["ignore", "inherit", "pipe"],
      // HOME stays real: on macOS a fake HOME has no login keychain, and safeStorage blocks the
      // main process on a keychain dialog. macOS keeps its Electron profile in the runner's HOME.
      env: {
        ...process.env,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
      },
    },
  );
  const endpoint = await waitForDevToolsEndpoint(child);
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  step = "waiting for the first window";
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
  } catch (error) {
    try {
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      await page.screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 });
    } catch (artifactError) {
      console.error("Could not save the smoke check screenshot.", artifactError);
    }
    throw error;
  }
  step = "running __mail-thumbnail";
  await runMailThumbnailSmoke(executable, resolveDesktopServerEntry(executable, values.app), home);
  console.log(
    "Desktop launch check passed: the app opened, showed the seeded thread, and encoded a mail thumbnail.",
  );
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  try {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    const logs = NodePath.join(t3Home, "userdata/logs");
    if (NodeFS.existsSync(logs)) {
      NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
      const serverLog = NodePath.join(logs, "server-child.log");
      if (NodeFS.existsSync(serverLog)) {
        console.error("\nLast backend output (server-child.log):");
        console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
      }
    }
  } catch (artifactError) {
    console.error("Could not save smoke check artifacts.", artifactError);
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    // Let the app quit cleanly, but a hung app never does; kill it so the job does not wait.
    const exited = new Promise((resolve) => child?.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
