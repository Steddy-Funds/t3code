#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-fetch -- drives a server and CLIs from outside
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeZlib from "node:zlib";

import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";

import { makeFakeChildKeyGateway } from "../apps/server/testkit/FakeChildKeyGateway.ts";

const HELP = `Usage: node scripts/model-env-in-shells.ts claudeAgent|codex...

Runs a real T3 server and the real CLI on a throwaway home against a fake gateway, in a
project whose t3.json has modelEnv. Checks which key the agent's own calls carry and which
key a curl from its shell carries, before and after the gateway starts to take child keys, and
then looks for the key in every file of T3's home and in every process's arguments.`;

const AGENTS_KEY = "made-up-key-the-agent-runs-on";
const SIGN_IN_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY"] as const;
const MODEL_ENV = {
  ...Object.fromEntries(SIGN_IN_NAMES.map((name) => [name, "{key}"])),
  OPENAI_BASE_URL: "{url}/v1",
  CLIPROXYAPI_API_KEY: "{key}",
};
const DRIVERS = ["claudeAgent", "codex"] as const;
type Driver = (typeof DRIVERS)[number];
type Json = Record<string, unknown>;

const asList = (value: unknown) => (Array.isArray(value) ? (value as ReadonlyArray<Json>) : []);

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const until = async (what: string, isTrue: () => boolean, timeoutMs = 60_000) => {
  const endsAt = Date.now() + timeoutMs;
  while (!isTrue()) {
    if (Date.now() > endsAt) throw new Error(`Timed out waiting until ${what}`);
    await NodeTimersPromises.setTimeout(50);
  }
};

const keysIn = (request: NodeHttp.IncomingMessage) =>
  [
    String(request.headers.authorization ?? "").replace("Bearer ", ""),
    String(request.headers["x-api-key"] ?? ""),
  ].filter(Boolean);

class Gateway {
  readonly agentKeys = new Set<string>();
  readonly appCalls: Array<{ readonly keys: ReadonlyArray<string>; readonly isKnown: boolean }> =
    [];
  readonly childKeys = makeFakeChildKeyGateway();
  childKeyReads = 0;
  command = "";
  #nextId = 1;
  readonly #server = NodeHttp.createServer((request, response) => {
    void this.#answer(request, response);
  });

  constructor() {
    this.childKeys.parents.add(AGENTS_KEY);
    this.childKeys.takesChildKeys = false;
  }

  knows(key: string | undefined) {
    const hash = NodeCrypto.createHash("sha256")
      .update(key ?? "")
      .digest("hex");
    return this.childKeys.children().some(({ keySha256 }) => keySha256 === hash);
  }

  async listen() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.#server.address() as NodeNet.AddressInfo).port}`;
  }

  stop() {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  async #answer(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const path = (request.url ?? "").split("?")[0]!;
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (path === "/v1/app-call") {
      const keys = keysIn(request);
      this.appCalls.push({ keys, isKnown: this.knows(keys[0]) });
      return json(200, {});
    }
    if (path.startsWith("/v1/budgets/keys")) {
      const { status, body } = this.childKeys.answer(
        request.method ?? "GET",
        new URL(request.url ?? "", "http://127.0.0.1"),
        keysIn(request)[0],
        chunks.length === 0 ? null : String(Buffer.concat(chunks)),
        Date.now(),
      );
      if (request.method === "GET" && status === 200) this.childKeyReads++;
      return json(status, body);
    }
    for (const key of keysIn(request)) this.agentKeys.add(key);
    if (request.method !== "POST") return json(path.endsWith("/models") ? 200 : 404, { data: [] });
    if (path.endsWith("/count_tokens")) return json(200, { input_tokens: 1000 });
    const raw = Buffer.concat(chunks);
    const isZstd = request.headers["content-encoding"] === "zstd";
    const body = JSON.parse(String(isZstd ? NodeZlib.zstdDecompressSync(raw) : raw)) as Json;
    const isClaude = path.endsWith("/messages");
    const said = asList(isClaude ? body.messages : body.input);
    const answered = said.findLastIndex(
      ({ role, type }) => role === "assistant" || String(type).endsWith("_call"),
    );
    const isTurnStart = JSON.stringify(said.slice(answered + 1)).includes("[[run it]]");
    if (isClaude) return this.#sayClaude(response, body, isTurnStart);
    this.#sayCodex(response, isTurnStart);
  }

  #sayClaude(response: NodeHttp.ServerResponse, body: Json, isTurnStart: boolean) {
    const callsTool = isTurnStart && asList(body.tools).some(({ name }) => name === "Bash");
    const id = this.#nextId++;
    const input = { command: this.command, description: "Call the app" };
    const block = callsTool
      ? { type: "tool_use", id: `toolu_fake${id}`, name: "Bash", input }
      : { type: "text", text: "Done" };
    const message = {
      id: `msg_fake${id}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [block],
      stop_reason: callsTool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 10 },
    };
    if (body.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(message));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: Json) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { ...message, content: [], stop_reason: null } });
    send("content_block_start", {
      index: 0,
      content_block: callsTool ? { ...block, input: {} } : { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: callsTool
        ? { type: "input_json_delta", partial_json: JSON.stringify(input) }
        : { type: "text_delta", text: "Done" },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 10 },
    });
    send("message_stop", {});
    response.end();
  }

  #sayCodex(response: NodeHttp.ServerResponse, isTurnStart: boolean) {
    const id = this.#nextId++;
    const item = isTurnStart
      ? {
          type: "custom_tool_call",
          id: `ctc_fake${id}`,
          call_id: `call_fake${id}`,
          status: "completed",
          name: "exec",
          namespace: "functions",
          input: `const r = await tools.exec_command({cmd: ${JSON.stringify(this.command)}}); text(r.output);`,
        }
      : {
          type: "message",
          id: `msg_fake${id}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Done", annotations: [] }],
        };
    const usage = { input_tokens: 1000, output_tokens: 10, total_tokens: 1010 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data: Json) =>
      response.write(`event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: "response.created", response: { id: `resp_fake${id}` } });
    send({ type: "response.output_item.done", output_index: 0, item });
    send({ type: "response.completed", response: { id: `resp_fake${id}`, usage } });
    response.end();
  }
}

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

async function prove(driver: Driver) {
  const app = NodePath.join(import.meta.dirname, "..");
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-model-env-"));
  const at = (...parts: ReadonlyArray<string>) => NodePath.join(home, ...parts);
  const [project, state, pidFile, mcpEnvironment] = [
    at("project"),
    at("t3/userdata"),
    at("shell.pid"),
    at("mcp.env"),
  ];
  const gateway = new Gateway();
  const url = await gateway.listen();
  console.log(`\n=== ${driver} ${home}`);
  for (const folder of [at("user/.claude"), at("user/.codex"), project, state])
    NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(project, "t3.json"), JSON.stringify({ modelEnv: MODEL_ENV }));
  NodeFS.writeFileSync(
    at("user/.codex/config.toml"),
    `model_provider = "fake"
[model_providers.fake]
name = "fake"
base_url = "${url}/v1"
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
  const environment =
    driver === "codex"
      ? [{ name: "FAKE_KEY", value: AGENTS_KEY }]
      : [
          { name: "ANTHROPIC_BASE_URL", value: url },
          { name: "ANTHROPIC_AUTH_TOKEN", value: AGENTS_KEY },
        ];
  const others = ["cursor", "muse", "pi", "opencode", "antigravity", ...DRIVERS];
  NodeFS.writeFileSync(
    NodePath.join(state, "settings.json"),
    JSON.stringify({
      defaultModelSelection: { instanceId: driver, model },
      providerInstances: Object.fromEntries(
        others.map((other) => [
          other,
          other === driver
            ? { driver, enabled: true, environment }
            : { driver: other, enabled: false },
        ]),
      ),
    }),
  );
  const { PATH = "" } = process.env;
  const env = {
    PATH,
    HOME: at("user"),
    T3CODE_TELEMETRY_ENABLED: "false",
    APP_KEYS_BUILDS: at("builds"),
  };
  const bin = ["apps/server/src/bin.ts"];
  const countBuilds = ["--import", NodePath.join(app, "scripts/scenarios/countAppKeysBuilds.mjs")];
  const log = NodeFS.openSync(at("t3/server.log"), "a");
  const server = NodeChildProcess.spawn(
    process.execPath,
    [
      ...countBuilds,
      ...bin,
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
        [...bin, ...args, "--base-dir", at("t3")],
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
  const type = async (threadId: string) => {
    const token = (await cli("auth", "session", "issue", "--token-only")).trim();
    const { origin } = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8"));
    const issued = await fetch(`${origin}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const { ticket } = (await issued.json()) as { readonly ticket: string };
    const socket = new WebSocket(
      `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
    );
    const answer = Promise.withResolvers<void>();
    socket.addEventListener("error", () => answer.reject(new Error("The socket failed")));
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.dispatchCommand",
          payload: {
            commandId: `command:${NodeCrypto.randomUUID()}`,
            type: "message.dispatch",
            threadId,
            messageId: `message:${NodeCrypto.randomUUID()}`,
            text: "[[run it]]",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          },
          headers: [],
        }),
      ),
    );
    socket.addEventListener("message", ({ data }) => {
      for (const message of [JSON.parse(String(data))].flat()) {
        if (message._tag !== "Exit") continue;
        if (message.exit._tag === "Success") answer.resolve();
        else answer.reject(new Error(JSON.stringify(message.exit).slice(0, 600)));
      }
    });
    await answer.promise.finally(() => socket.close());
  };
  const finishedRuns = () =>
    query<{ status: string }>(
      `SELECT json_extract(payload_json, '$.status') AS status FROM orchestration_v2_projection_runs`,
    ).filter(({ status }) => status === "completed").length;

  gateway.command = [
    `printf 'header = "x-api-key: %s"\\nurl = "%s"\\n' "\${OPENAI_API_KEY-}" "\${OPENAI_BASE_URL-${url}/v1}/app-call" | curl -s -K -`,
    `echo "$$" > '${pidFile}'`,
    'echo "the shell says ${ANTHROPIC_API_KEY-} ${CLIPROXYAPI_API_KEY-}"',
    "sleep 3",
  ].join("; ");
  try {
    await until("the server listens", () => NodeFS.existsSync(runtimeFile));
    await cli("project", "add", project, "--title", "demo");
    for (let tries = 0; ; tries++) {
      try {
        await cli(
          "thread",
          "start",
          project,
          "[[run it]]",
          "--title",
          "demo",
          "--provider",
          driver,
          "--model",
          model,
          "--json",
        );
        break;
      } catch (error) {
        if (tries === 20) throw error;
        await NodeTimersPromises.setTimeout(1000);
      }
    }
    await until("the first turn ends", () => finishedRuns() === 1);
    const builds = NodeFS.readFileSync(at("builds"), "utf8").trim().split("\n").length;
    check("the server builds AppKeys once", builds === 1, builds);
    check(
      "with a gateway that takes no child keys the shell has none",
      gateway.appCalls[0]?.keys.length === 0,
      gateway.appCalls,
    );

    const [{ thread_id: threadId } = { thread_id: "" }] = query<{ thread_id: string }>(
      "SELECT thread_id FROM orchestration_v2_projection_threads",
    );
    gateway.childKeys.takesChildKeys = true;
    await until("T3 asks the gateway again", () => gateway.childKeyReads > 0);
    await NodeTimersPromises.setTimeout(500);
    NodeFS.rmSync(pidFile);
    await type(threadId);
    await until("the second command runs", () => NodeFS.existsSync(pidFile));
    await NodeTimersPromises.setTimeout(300);
    const key = gateway.appCalls[1]?.keys[0] ?? "no key";
    const [shell = "", ...above] = ancestorsOf(NodeFS.readFileSync(pidFile, "utf8").trim());
    const inShell = namesHolding(shell, key).filter((name) => name in MODEL_ENV);
    const inAgents = above
      .filter((pid) => pid !== String(process.pid))
      .flatMap((pid) => namesHolding(pid, key).filter((name) => name in MODEL_ENV));
    const inArguments = NodeFS.readdirSync("/proc").filter(
      (pid) => /^\d+$/u.test(pid) && readProcess(pid, "cmdline").includes(key),
    );
    await until("the second turn ends", () => finishedRuns() === 2);

    check("the shell's call carries an app key", /^sk-t3c-[0-9a-f]{32}$/u.test(key), key.length);
    check("the gateway knew that key when the call came", gateway.appCalls[1]?.isKnown === true);
    check("the agent's own calls never do", !gateway.agentKeys.has(key), [...gateway.agentKeys]);
    check("the agent ran on its own key", gateway.agentKeys.has(AGENTS_KEY));
    console.log(`     the shell holds it as ${inShell.join(", ") || "exported by its file"}`);
    check(
      "no process above the shell holds it under a name of modelEnv",
      !inAgents.length,
      inAgents,
    );
    check("no process has it in its arguments", inArguments.length === 0, inArguments);
    if (driver === "codex")
      check(
        "Codex's MCP server does not get it",
        NodeFS.existsSync(mcpEnvironment) &&
          !NodeFS.readFileSync(mcpEnvironment, "utf8").includes(key),
      );
    await NodeTimersPromises.setTimeout(1000);
    const holding = NodeChildProcess.spawnSync("grep", ["-rlaF", key, home], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean)
      .map((file) => NodePath.relative(home, file));
    const inT3 = holding.filter((file) => !file.startsWith("user/"));
    check("no file of T3 or of the project has it", inT3.length === 0, inT3);
    console.log(`     the CLI's own transcripts have it: ${holding.join(", ") || "none"}`);
    const shown = query<{ n: number }>(
      `SELECT count(*) AS n FROM orchestration_v2_projection_turn_items WHERE payload_json LIKE '%the shell says sk-t3c-[hidden] sk-t3c-[hidden]%'`,
    );
    check("the thread shows the output with the key hidden", (shown[0]?.n ?? 0) > 0);
  } catch (error) {
    check("the run finishes", false, String(error));
  } finally {
    const ended = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await Promise.race([ended, NodeTimersPromises.setTimeout(20_000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    gateway.stop();
    if (failures === 0) NodeFS.rmSync(home, { recursive: true, force: true });
  }
}

const drivers = process.argv.slice(2).flatMap((name) => DRIVERS.filter((known) => known === name));
if (drivers.length === 0) {
  console.log(HELP);
  process.exit(1);
}
for (const driver of drivers) await prove(driver);
process.exitCode = failures === 0 ? 0 : 1;
