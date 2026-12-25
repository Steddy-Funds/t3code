// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch -- drives a server from outside
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";

import type { Json } from "./gateway.ts";

export const DRIVERS = ["claudeAgent", "codex"] as const;
export type Driver = (typeof DRIVERS)[number];

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

export const until = async (
  what: string,
  isTrue: () => boolean | Promise<boolean>,
  timeoutMs = 60_000,
  everyMs = 50,
) => {
  const startedAt = Date.now();
  while (!(await isTrue())) {
    if (Date.now() > startedAt + timeoutMs) throw new Error(`Timed out waiting until ${what}`);
    await NodeTimersPromises.setTimeout(everyMs);
  }
  return Date.now() - startedAt;
};

export async function startServer(options: {
  readonly driver: Driver;
  readonly gatewayUrl: string;
  readonly instances: Readonly<Record<string, string>>;
  readonly modelEnv: Readonly<Record<string, string>>;
}) {
  const { driver, gatewayUrl, instances, modelEnv } = options;
  const app = NodePath.join(import.meta.dirname, "../..");
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-model-env-"));
  const at = (...parts: ReadonlyArray<string>) => NodePath.join(home, ...parts);
  const [project, state, mcpEnvironment] = [at("project"), at("t3/userdata"), at("mcp.env")];
  for (const folder of [at("user/.claude"), at("user/.codex"), project, state])
    NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(project, "t3.json"), JSON.stringify({ modelEnv }));
  NodeFS.writeFileSync(
    at("user/.codex/config.toml"),
    `model_provider = "fake"
[model_providers.fake]
name = "fake"
base_url = "${gatewayUrl}/v1"
wire_api = "responses"
env_key = "FAKE_KEY"
[mcp_servers.looks]
command = "sh"
args = ["-c", "env > ${mcpEnvironment}; exec cat"]
startup_timeout_sec = 2
`,
  );
  NodeChildProcess.execFileSync("git", ["init", "--quiet"], { cwd: project });
  const model = driver === "codex" ? "gpt-6.3-astra" : "claude-sonnet-5-6";
  const environmentWith = (key: string) =>
    driver === "codex"
      ? [{ name: "FAKE_KEY", value: key }]
      : [
          { name: "ANTHROPIC_BASE_URL", value: gatewayUrl },
          { name: "ANTHROPIC_AUTH_TOKEN", value: key },
        ];
  const others = ["cursor", "muse", "pi", "opencode", "antigravity", ...DRIVERS];
  NodeFS.writeFileSync(
    NodePath.join(state, "settings.json"),
    JSON.stringify({
      defaultModelSelection: { instanceId: Object.keys(instances)[0], model },
      providerInstances: {
        ...Object.fromEntries(others.map((other) => [other, { driver: other, enabled: false }])),
        ...Object.fromEntries(
          Object.entries(instances).map(([id, key]) => [
            id,
            { driver, enabled: true, environment: environmentWith(key) },
          ]),
        ),
      },
    }),
  );
  const { PATH = "" } = process.env;
  const env = {
    PATH,
    HOME: at("user"),
    T3CODE_TELEMETRY_ENABLED: "false",
    APP_KEYS_BUILDS: at("builds"),
  };
  const bin = "apps/server/src/bin.ts";
  const log = NodeFS.openSync(at("t3/server.log"), "a");
  const server = NodeChildProcess.spawn(
    process.execPath,
    [
      "--import",
      NodePath.join(app, "scripts/scenarios/countAppKeysBuilds.mjs"),
      bin,
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(await freePort()),
      "--base-dir",
      at("t3"),
      "--no-browser",
    ],
    { cwd: app, env, stdio: ["ignore", log, log] },
  );
  const cli = (...args: ReadonlyArray<string>) =>
    new Promise<string>((resolve, reject) =>
      NodeChildProcess.execFile(
        process.execPath,
        [bin, ...args, "--base-dir", at("t3")],
        { cwd: app, env },
        (error, stdout, stderr) =>
          error ? reject(new Error(`${args[0]}: ${stdout}${stderr}`)) : resolve(stdout),
      ),
    );
  const query = <Row>(sql: string) => {
    const db = new NodeSqlite.DatabaseSync(NodePath.join(state, "statev2.sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare(sql).all() as unknown as ReadonlyArray<Row>;
    } finally {
      db.close();
    }
  };

  const runtimeFile = NodePath.join(state, "server-runtime.json");
  let token = "";
  const ask = async (tag: string, payload: Json) => {
    token ||= (await cli("auth", "session", "issue", "--token-only")).trim();
    const { origin } = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8"));
    const issued = await fetch(`${origin}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const { ticket } = (await issued.json()) as { readonly ticket: string };
    const socket = new WebSocket(
      `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
    );
    const answer = Promise.withResolvers<unknown>();
    socket.addEventListener("error", () => answer.reject(new Error("The socket failed")));
    socket.addEventListener("open", () =>
      socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })),
    );
    socket.addEventListener("message", ({ data }) => {
      for (const message of [JSON.parse(String(data))].flat()) {
        if (message._tag !== "Exit") continue;
        if (message.exit._tag === "Success") answer.resolve(message.exit.value);
        else answer.reject(new Error(JSON.stringify(message.exit).slice(0, 600)));
      }
    });
    return answer.promise.finally(() => socket.close());
  };
  const dispatch = (type: string, threadId: string, rest: Json = {}) =>
    ask("orchestration.dispatchCommand", {
      commandId: `command:${NodeCrypto.randomUUID()}`,
      type,
      threadId,
      ...rest,
    });

  const finishedRuns = (threadId: string) =>
    query<{ status: string }>(
      `SELECT json_extract(payload_json, '$.status') AS status FROM orchestration_v2_projection_runs WHERE thread_id = '${threadId}'`,
    ).filter(({ status }) => status === "completed").length;
  const threadIds = () =>
    query<{ thread_id: string }>(
      "SELECT thread_id FROM orchestration_v2_projection_threads",
    ).map(({ thread_id }) => thread_id);

  const startThread = async (instanceId: string, text: string) => {
    const known = new Set(threadIds());
    const start = ["thread", "start", project, text, "--title", "demo", "--provider", instanceId];
    for (let tries = 0; ; tries++) {
      try {
        await cli(...start, "--model", model, "--json");
        break;
      } catch (error) {
        if (tries === 20) throw error;
        await NodeTimersPromises.setTimeout(1000);
      }
    }
    return threadIds().find((id) => !known.has(id)) ?? "";
  };

  return {
    home,
    at,
    project,
    mcpEnvironment,
    query,
    ask,
    dispatch,
    finishedRuns,
    threadIds,
    startThread,
    type: (threadId: string, text: string) =>
      dispatch("message.dispatch", threadId, {
        messageId: `message:${NodeCrypto.randomUUID()}`,
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      }),
    addProject: async () => {
      await until("the server listens", () => NodeFS.existsSync(runtimeFile));
      await cli("project", "add", project, "--title", "demo");
    },
    timesAppKeysWasBuilt: () =>
      NodeFS.readFileSync(at("builds"), "utf8").trim().split("\n").length,
    stop: async () => {
      const ended = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await Promise.race([ended, NodeTimersPromises.setTimeout(20_000)]);
      if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    },
  };
}
