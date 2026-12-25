#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch, effecttsgo/global-date -- drives a server and CLIs from outside
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { CALL_IT, Gateway, RUN_IT } from "./model-env-in-shells/gateway.ts";
import {
  DRIVERS,
  type Driver,
  startServer,
  until,
} from "./model-env-in-shells/throwawayServer.ts";

const HELP = `Usage: node scripts/model-env-in-shells.ts [--gateway-url <url>] claudeAgent|codex...

Runs a real T3 server and the real CLI on a throwaway home against a fake gateway, in a
project whose t3.json has modelEnv. Checks which key the agent's own calls carry and which
key a curl from its shell carries, before and after the gateway starts to take child keys, and
then looks for the key in every file of T3's home and in every process's arguments.

--gateway-url puts a real gateway in the fake's place, with made-up logins: every call passes
through it, and only an agent's own turns get their words from here. It must know the keys
client-agent (may have children) and client-product (may not), and each call must cost more than
nothing. The gateway's own test/child-keys-gateway.py starts one. This adds what a thread's
cost says, a key's cap, and what archiving does to a key.`;

const AGENTS_KEY = "made-up-key-the-agent-runs-on";
const MAY_HAVE_CHILDREN = "client-agent";
const MAY_NOT = "client-product";
const SIGN_IN_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY"] as const;
const MODEL_ENV = {
  ...Object.fromEntries(SIGN_IN_NAMES.map((name) => [name, "{key}"])),
  OPENAI_BASE_URL: "{url}/v1",
  CLIPROXYAPI_API_KEY: "{key}",
};
const APP_KEY = /^sk-t3c-[0-9a-f]{32}$/u;

let failures = 0;
const check = (what: string, isTrue: boolean, found?: unknown) => {
  console.log(`${isTrue ? "ok  " : "FAIL"} ${what}${isTrue ? "" : `: ${JSON.stringify(found)}`}`);
  if (!isTrue) failures++;
};

const readProcess = (pid: string, file: "environ" | "cmdline" | "stat") => {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch {
    return "";
  }
};

const ancestorsOf = (pid: string) => {
  const found: Array<string> = [];
  for (let at = pid; at !== "" && at !== "0" && at !== "1";) {
    found.push(at);
    at = readProcess(at, "stat").split(") ").at(-1)?.split(" ")[1] ?? "";
  }
  return found;
};

const namesHolding = (pid: string, key: string) =>
  readProcess(pid, "environ")
    .split("\0")
    .filter((variable) => variable.endsWith(`=${key}`))
    .map((variable) => variable.split("=")[0]!);

type Server = Awaited<ReturnType<typeof startServer>>;

const checkProcesses = (shellPid: string, key: string) => {
  const [shell = "", ...above] = ancestorsOf(shellPid);
  const inShell = namesHolding(shell, key).filter((name) => name in MODEL_ENV);
  const inAgents = above
    .filter((pid) => pid !== String(process.pid))
    .flatMap((pid) => namesHolding(pid, key));
  const inArguments = NodeFS.readdirSync("/proc").filter(
    (pid) => /^\d+$/u.test(pid) && readProcess(pid, "cmdline").includes(key),
  );
  console.log(`     the shell holds it as ${inShell.join(", ") || "exported by its file"}`);
  check("no process above the shell has a variable that is the key", !inAgents.length, inAgents);
  check("no process has it in its arguments", inArguments.length === 0, inArguments);
};

const checkFiles = async (t3: Server, driver: Driver, keys: ReadonlyArray<string>) => {
  if (driver === "codex") {
    const environment = NodeFS.existsSync(t3.mcpEnvironment)
      ? NodeFS.readFileSync(t3.mcpEnvironment, "utf8")
      : null;
    check(
      "Codex's MCP server does not get it",
      environment !== null && !keys.some((key) => environment.includes(key)),
    );
  }
  await NodeTimersPromises.setTimeout(1000);
  const patterns = keys.flatMap((key) => ["-e", key]);
  const holding = NodeChildProcess.spawnSync("grep", ["-rlaF", ...patterns, t3.home], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter(Boolean)
    .map((file) => NodePath.relative(t3.home, file));
  const inT3 = holding.filter(
    (file) => !file.startsWith("user/") && !file.startsWith("t3/userdata/secrets/files/"),
  );
  check("no file of T3 or of the project has it", inT3.length === 0, inT3);
  console.log(
    `     outside T3's own answer to t3_app_key, these have it: ${holding.join(", ") || "none"}`,
  );
};

const showsItHidden = (t3: Server) => {
  const shown = t3.query<{ n: number }>(
    `SELECT count(*) AS n FROM orchestration_v2_projection_turn_items WHERE payload_json LIKE '%the shell says sk-t3c-[hidden] sk-t3c-[hidden]%'`,
  );
  check("the thread shows the output with the key hidden", (shown[0]?.n ?? 0) > 0);
};

const using = async (
  t3: Server,
  gateway: Gateway,
  prove: () => Promise<void>,
) => {
  const failedBefore = failures;
  try {
    await prove();
  } catch (error) {
    check("the run finishes", false, String(error));
  } finally {
    await t3.stop();
    gateway.stop();
    if (failures === failedBefore) NodeFS.rmSync(t3.home, { recursive: true, force: true });
  }
};

const seconds = (ms: number | null) => `${Math.round((ms ?? 0) / 1000)} s`;
const SAY_THE_KEY = 'echo "the shell says ${ANTHROPIC_API_KEY-} ${CLIPROXYAPI_API_KEY-}"';

async function proveOnFake(driver: Driver) {
  const gateway = new Gateway(AGENTS_KEY, null);
  const url = await gateway.listen();
  const t3 = await startServer({
    driver,
    gatewayUrl: url,
    instances: { [driver]: AGENTS_KEY },
    modelEnv: MODEL_ENV,
  });
  console.log(`\n=== ${driver} ${t3.home}`);
  const pidFile = t3.at("shell.pid");
  gateway.command = [
    `printf 'header = "x-api-key: %s"\\nurl = "%s"\\n' "\${OPENAI_API_KEY-}" "\${OPENAI_BASE_URL-${url}/v1}/app-call" | curl -s -K -`,
    `echo "$$" > '${pidFile}'`,
    SAY_THE_KEY,
    "sleep 3",
  ].join("; ");
  await using(t3, gateway, async () => {
    await t3.addProject();
    const threadId = await t3.startThread(driver, RUN_IT);
    await until("the first turn ends", () => t3.finishedRuns(threadId) === 1);
    const builds = t3.timesAppKeysWasBuilt();
    check("the server builds AppKeys once", builds === 1, builds);
    check(
      "with a gateway that takes no child keys the shell has none",
      gateway.appCalls[0]?.keys.length === 0,
      gateway.appCalls,
    );

    gateway.childKeys.takesChildKeys = true;
    await until("T3 asks the gateway again", () => gateway.childKeyReads > 0);
    await NodeTimersPromises.setTimeout(500);
    NodeFS.rmSync(pidFile);
    await t3.type(threadId, RUN_IT);
    await until("the second command runs", () => NodeFS.existsSync(pidFile));
    await NodeTimersPromises.setTimeout(300);
    const key = gateway.appCalls[1]?.keys[0] ?? "no key";
    checkProcesses(NodeFS.readFileSync(pidFile, "utf8").trim(), key);
    await until("the second turn ends", () => t3.finishedRuns(threadId) === 2);

    check("the shell's call carries an app key", APP_KEY.test(key), key.length);
    check("the gateway knew that key when the call came", gateway.appCalls[1]?.isKnown === true);
    check("the agent's own calls never do", !gateway.agentKeys.has(key), [...gateway.agentKeys]);
    check("the agent ran on its own key", gateway.agentKeys.has(AGENTS_KEY));
    await checkFiles(t3, driver, [key]);
    showsItHidden(t3);
  });
}

const APP_CALL = JSON.stringify({
  model: "claude-haiku-5-5",
  max_tokens: 10,
  messages: [{ role: "user", content: "hi" }],
});

interface AppUse {
  readonly label: string;
  readonly usd: number;
  readonly calls: number;
}
interface Usage {
  readonly thread: { readonly apps?: ReadonlyArray<AppUse> };
  readonly tree: { readonly apps?: ReadonlyArray<AppUse> };
}

async function proveOnGateway(driver: Driver, behind: string) {
  const gateway = new Gateway(AGENTS_KEY, behind);
  const url = await gateway.listen();
  const t3 = await startServer({
    driver,
    gatewayUrl: url,
    instances: { [driver]: MAY_HAVE_CHILDREN, refused: MAY_NOT },
    modelEnv: MODEL_ENV,
  });
  console.log(`\n=== ${driver} on ${behind} ${t3.home}`);
  const answers = t3.at("answers");
  const pidFile = t3.at("shell.pid");
  const curl = (key: string) =>
    `printf 'header = "x-api-key: %s"\\n' "${key}" | curl -s -K - -H 'content-type: application/json' -d '${APP_CALL}' -w ' %{http_code}\\n' "${url}/v1/messages" >> '${answers}'`;
  const statuses = () =>
    NodeFS.existsSync(answers)
      ? [...NodeFS.readFileSync(answers, "utf8").matchAll(/ (\d{3})$/gmu)].map(([, status]) =>
          Number(status),
        )
      : [];
  const listed = async () => {
    const response = await fetch(`${behind}/v1/budgets/keys`, {
      headers: { authorization: `Bearer ${MAY_HAVE_CHILDREN}` },
    });
    const { keys } = (await response.json()) as {
      readonly keys: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly used_usd: number;
        readonly calls: number;
        readonly refused: number;
        readonly cap_usd: number | null;
        readonly ended: boolean;
      }>;
    };
    return keys;
  };
  const status = async (key: string) => {
    const response = await fetch(`${behind}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: APP_CALL,
    });
    await response.arrayBuffer();
    return response.status;
  };
  const appKeysSeen = () => [
    ...new Set(gateway.modelCalls.flatMap(({ keys }) => keys.filter((key) => APP_KEY.test(key)))),
  ];
  const turn = async (threadId: string, text: string) => {
    const before = t3.finishedRuns(threadId);
    await t3.type(threadId, text);
    await until("the turn ends", () => t3.finishedRuns(threadId) > before);
  };
  const usage = async (threadId: string) =>
    (await t3.ask("server.getThreadUsage", { threadId })) as Usage;
  const usdOf = (scope: Usage["thread"], label: string) =>
    scope.apps?.find((app) => app.label === label)?.usd ?? 0;
  const isUsd = (found: number, expected: number) => Math.abs(found - expected) < 1e-9;

  await using(t3, gateway, async () => {
    await t3.addProject();
    const known = new Set((await listed()).map(({ id }) => id));
    const ofThisRun = async () => (await listed()).filter(({ id }) => !known.has(id));

    gateway.command = [curl("${OPENAI_API_KEY-}"), SAY_THE_KEY].join("; ");
    const refused = await t3.startThread("refused", RUN_IT);
    await until("the refused thread's turn ends", () => t3.finishedRuns(refused) === 1);
    check(
      "a key that may not have children: no key in the shell, and the agent works as before",
      statuses()[0] === 401 && appKeysSeen().length === 0 && gateway.agentKeys.has(MAY_NOT),
      { statuses: statuses(), seen: appKeysSeen().length },
    );
    check("and the gateway was given no child of it", (await ofThisRun()).length === 0);

    gateway.command = [
      curl("${OPENAI_API_KEY-}"),
      `echo "$$" > '${pidFile}'`,
      SAY_THE_KEY,
      "sleep 3",
    ].join("; ");
    const threadId = await t3.startThread(driver, RUN_IT);
    await until("the command runs", () => NodeFS.existsSync(pidFile));
    await NodeTimersPromises.setTimeout(300);
    const [key = "no key"] = appKeysSeen();
    checkProcesses(NodeFS.readFileSync(pidFile, "utf8").trim(), key);
    await until("the turn ends", () => t3.finishedRuns(threadId) === 1);
    check(
      "a thread's first shell has a key, and the gateway serves a call with it",
      statuses()[1] === 200,
      statuses(),
    );
    const cost = (await ofThisRun())[0]?.used_usd ?? 0;
    check("the call cost something", cost > 0, await ofThisRun());

    gateway.toolCall = {
      name: "delegate_task",
      input: { task: RUN_IT, title: "a child", mode: "async" },
    };
    const known2 = new Set(t3.threadIds());
    await t3.type(threadId, CALL_IT);
    await until("the thread has a child", () => t3.threadIds().some((id) => !known2.has(id)));
    const child = t3.threadIds().find((id) => !known2.has(id)) ?? "";
    await until("the child's turn ends", () => t3.finishedRuns(child) === 1);
    const endedAt = Date.now();
    const seen = appKeysSeen();
    check("a child thread has a key of its own", seen.length === 2, seen.length);
    let [ofThread, ofChild] = [await usage(threadId), await usage(child)];
    const tookMs = await until(
      "both calls are in the threads' cost",
      async () => {
        [ofThread, ofChild] = [await usage(threadId), await usage(child)];
        return isUsd(usdOf(ofThread.tree, "shell"), 2 * cost);
      },
      90_000,
      500,
    ).catch(() => Date.now() - endedAt);
    check(
      `the exact amount is in each thread's cost and in the one above, after ${seconds(tookMs)}`,
      tookMs < 60_000 &&
        isUsd(usdOf(ofThread.thread, "shell"), cost) &&
        isUsd(usdOf(ofChild.thread, "shell"), cost) &&
        isUsd(usdOf(ofThread.tree, "shell"), 2 * cost),
      { cost, thread: ofThread.thread.apps, tree: ofThread.tree.apps, child: ofChild.thread.apps },
    );
    await until("the thread's turns end", () => t3.finishedRuns(threadId) >= 2);
    await NodeTimersPromises.setTimeout(3000);

    const askForKey = async (usd: number) => {
      gateway.toolCall = { name: "t3_app_key", input: { label: "a capped run", usd } };
      const already = gateway.toolResults.length;
      await turn(threadId, CALL_IT);
      const file = /[^"\\\s]*\/secrets\/files\/[^"\\\s]+/u.exec(
        gateway.toolResults.slice(already).join("\n"),
      )?.[0];
      if (file === undefined)
        throw new Error(`No file: ${gateway.toolResults.slice(already).join("\n").slice(0, 900)}`);
      return file;
    };
    const file = await askForKey(1.5 * cost);
    const cappedKey = NodeFS.readFileSync(file, "utf8").trim();
    check(
      "t3_app_key gives a second key, in a file only its owner can read",
      APP_KEY.test(cappedKey) &&
        !seen.includes(cappedKey) &&
        (NodeFS.statSync(file).mode & 0o777) === 0o600,
    );
    const appCallWithFile = curl(`$(cat '${file}')`);
    NodeFS.rmSync(answers);
    gateway.command = Array.from({ length: 3 }, () => `${appCallWithFile}; sleep 1`).join("; ");
    await turn(threadId, RUN_IT);
    check(
      "a call past its cap gets 429, and says Thread budget",
      statuses().join(" ") === "200 200 429" &&
        NodeFS.readFileSync(answers, "utf8").includes("Thread budget"),
      statuses(),
    );
    const raised = await askForKey(3.5 * cost);
    NodeFS.rmSync(answers);
    gateway.command = appCallWithFile;
    await turn(threadId, RUN_IT);
    check(
      "the same label with a higher cap is the same key, and the next call passes",
      raised === file && statuses().join(" ") === "200",
      statuses(),
    );

    await t3.dispatch("thread.archive", threadId);
    const isAll = async (expected: number) =>
      (await status(key)) === expected && (await status(cappedKey)) === expected;
    const closed = await until("archiving ends the keys", () => isAll(401), 60_000, 1000).catch(
      () => null,
    );
    check(
      `archiving the thread ends both its keys (401), after ${seconds(closed)}`,
      closed !== null,
    );
    await t3.dispatch("thread.unarchive", threadId);
    const opened = await until(
      "coming back opens the key",
      async () => (await status(key)) === 200,
      60_000,
      1000,
    ).catch(() => null);
    check(`coming back opens it, after ${seconds(opened)}`, opened !== null);

    const ofAgents = gateway.modelCalls.filter(({ keys }) => !keys.some((k) => APP_KEY.test(k)));
    const agentsKeys = [...new Set(ofAgents.flatMap(({ keys }) => keys))].sort();
    check(
      "every turn of an agent ran on the key it signs in with",
      agentsKeys.join(" ") === `${MAY_HAVE_CHILDREN} ${MAY_NOT}` &&
        gateway.modelCalls.every(
          ({ keys, path }) => !keys.some((k) => APP_KEY.test(k)) || path === "/v1/messages",
        ),
      agentsKeys.length,
    );
    await until("the gateway counted every call", async () => {
      const rows = await ofThisRun();
      return rows.length === 3;
    });
    for (const { label, used_usd, calls, refused: turnedAway } of await ofThisRun())
      check(
        `the gateway counts ${calls} calls, ${turnedAway} refused, at $${used_usd} on "${label.split("/").at(-1)}"`,
        isUsd(used_usd, calls * cost),
        { used_usd, calls, cost },
      );
    await checkFiles(t3, driver, [...seen, cappedKey]);
    showsItHidden(t3);
  });
}

const { values, positionals } = NodeUtil.parseArgs({
  options: { "gateway-url": { type: "string" } },
  allowPositionals: true,
});
const drivers = positionals.flatMap((name) => DRIVERS.filter((known) => known === name));
if (drivers.length === 0) {
  console.log(HELP);
  process.exit(1);
}
const behind = values["gateway-url"]?.replace(/\/$/u, "");
for (const driver of drivers)
  await (behind === undefined ? proveOnFake(driver) : proveOnGateway(driver, behind));
process.exitCode = failures === 0 ? 0 : 1;
