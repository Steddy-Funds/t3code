#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-fetch -- drives a server and CLIs from outside
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";

import {
  CAUSES,
  FakeBudgetGateway,
  roleMark,
  type ClosedBy,
  type Step,
} from "./scenarios/fakeBudgetGateway.ts";

const HELP = `Usage: node scripts/gateway-budget-refusals.ts <case>... [--app <checkout>] [--first-app <checkout>] [--auto-resume] [--provider codex] [--codex-key env|login|loginAndHeader] [--keep-bodies] [--cause budget|login|listedLogin|providerLimit|error]

Runs a real T3 server and the real CLI on a throwaway home against a fake gateway that
refuses on a key budget, and prints what each thread did. The home is removed at the end; --keep-bodies
keeps it, with the body of every call.
Cases: midTurn, wokenThenRefused, childrenRefused, reportRefused, messages, restart, openLate, openEarly, loginUsedUp, listedLoginUsedUp, swarm,
pieces, piecesRestart, piecesCutOff, piecesTwoClosings, repeatedPiece, queuedMessage, unreadResult, keys, keysMoved, keysCompactFirst, keysBehindWork, keysBehindRefusal.
The keys cases check which gateway key each thread's calls carry; Codex needs --codex-key login for them.
queuedMessage and unreadResult stop single threads and check what the thread above
hears; with --first-app the server starts on that checkout and restarts on --app.
A server from before the fix told of queuedMessage under --cause error too, so skip that pair.

With --codex-key login the key is only in the auth.json of the instance's shadow home. With loginAndHeader
the shared config.toml and auth.json carry another key besides, and the instance's own must count.

In the pieces cases every piece of work notes its start and its end in a file, and each
must be there once after the budget closed in the middle of them. piecesCutOff restarts the server while
pieces run: only those may run again. repeatedPiece makes a piece run
twice and checks that the count shows it.`;

const OWN_KEY = "scenario-key";
const SHARED_KEY = "shared-key";
const USER_KEY = "scenario-user-key";
const SPARE_KEY = "scenario-spare-key";
const OTHER_INSTANCES_KEY = "scenario-other-instances-key";
const CODEX_KEYS = ["env", "login", "loginAndHeader"] as const;
const FORECAST_MS = 62_000;
const WATCH_MS = 75_000;
const ROLES = ["R", "C", "B1", "B2"] as const;

interface Options {
  readonly app: string;
  readonly firstApp: string | undefined;
  readonly autoResume: boolean;
  readonly keepBodies: boolean;
  readonly cause: ClosedBy;
  readonly provider: "claudeAgent" | "codex";
  readonly codexKey: (typeof CODEX_KEYS)[number];
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = NodeNet.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const until = async (what: string, isTrue: () => boolean, timeoutMs = 45_000) => {
  const endsAt = Date.now() + timeoutMs;
  while (!isTrue()) {
    if (Date.now() > endsAt) throw new Error(`Timed out waiting until ${what}`);
    await NodeTimersPromises.setTimeout(50);
  }
};

interface RunRow {
  readonly role: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: string;
  readonly held: boolean;
  readonly key: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly text: string;
  readonly by: string;
  readonly failure: {
    readonly class: string;
    readonly resetAt?: string;
    readonly outage?: string;
  } | null;
  readonly failureText: string | null;
}

class Machine {
  readonly gateway = new FakeBudgetGateway();
  readonly home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-budget-"));
  readonly options: Options;
  readonly startedAt = Date.now();
  hasOtherInstance = false;
  #server: NodeChildProcess.ChildProcess | undefined;
  #app: string;

  constructor(options: Options) {
    this.options = options;
    this.#app = this.firstApp;
  }

  check(what: string, isTrue: boolean) {
    this.note(`${isTrue ? "ok  " : "FAIL"} ${what}`);
    if (!isTrue) process.exitCode = 1;
  }

  get firstApp() {
    return this.options.firstApp ?? this.options.app;
  }

  async restart(app = this.options.app) {
    await this.kill();
    this.#app = app;
    await this.start();
  }

  get #env() {
    const { PATH = "" } = process.env;
    return { PATH, HOME: NodePath.join(this.home, "user"), T3CODE_TELEMETRY_ENABLED: "false" };
  }

  note(text: string) {
    console.log(`${((Date.now() - this.startedAt) / 1000).toFixed(1).padStart(6)}s  ${text}`);
  }

  async prepare() {
    const url = await this.gateway.listen();
    this.gateway.url = url;
    this.gateway.piecesFile = NodePath.join(this.home, "pieces.log");
    NodeFS.writeFileSync(this.gateway.piecesFile, "");
    if (this.options.keepBodies) this.gateway.bodiesFile = NodePath.join(this.home, "bodies.jsonl");
    const { provider, autoResume, codexKey } = this.options;
    this.gateway.ownKey = OWN_KEY;
    const own = NodePath.join(this.home, "user");
    const config = NodePath.join(own, provider === "codex" ? ".codex" : ".claude");
    const project = NodePath.join(this.home, "project");
    for (const folder of [config, project, NodePath.join(this.home, "t3/userdata")])
      NodeFS.mkdirSync(folder, { recursive: true });
    const shadow = NodePath.join(own, "codex-shadow");
    if (provider === "codex") {
      const signIn = {
        env: 'env_key = "FAKE_KEY"',
        login: "requires_openai_auth = true",
        loginAndHeader: `requires_openai_auth = true\nhttp_headers = { X-Api-Key = "${SHARED_KEY}" }`,
      }[codexKey];
      NodeFS.writeFileSync(
        NodePath.join(config, "config.toml"),
        `model_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${url}/v1"\nwire_api = "responses"\n${signIn}\n`,
      );
      const signInWith = (home: string, key: string) =>
        NodeFS.writeFileSync(
          NodePath.join(home, "auth.json"),
          JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: key }),
        );
      if (codexKey !== "env") {
        NodeFS.mkdirSync(shadow, { recursive: true });
        signInWith(shadow, OWN_KEY);
      }
      if (codexKey === "loginAndHeader") signInWith(config, SHARED_KEY);
    }
    NodeFS.writeFileSync(NodePath.join(project, "README.md"), "");
    for (const args of [
      ["init", "--quiet", "--initial-branch=main"],
      ["add", "--all"],
      [
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--quiet",
        "--message",
        "Initial commit",
      ],
    ])
      NodeChildProcess.execFileSync("git", args, { cwd: project });
    const environment =
      provider === "codex"
        ? codexKey === "env"
          ? [{ name: "FAKE_KEY", value: OWN_KEY }]
          : []
        : [
            { name: "ANTHROPIC_BASE_URL", value: url },
            { name: "ANTHROPIC_AUTH_TOKEN", value: OWN_KEY },
          ];
    const otherShadow = NodePath.join(own, "codex-other-shadow");
    if (this.hasOtherInstance && provider === "codex") {
      NodeFS.mkdirSync(otherShadow, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(otherShadow, "auth.json"),
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: OTHER_INSTANCES_KEY }),
      );
    }
    const otherInstance = {
      driver: provider,
      enabled: true,
      displayName: "Other",
      ...(provider === "codex"
        ? { config: { homePath: config, shadowHomePath: otherShadow } }
        : {
            environment: [
              { name: "ANTHROPIC_BASE_URL", value: url },
              { name: "ANTHROPIC_AUTH_TOKEN", value: OTHER_INSTANCES_KEY },
            ],
          }),
    };
    const others = ["codex", "claudeAgent", "cursor", "muse", "pi", "opencode", "antigravity"];
    NodeFS.writeFileSync(
      NodePath.join(this.home, "t3/userdata/settings.json"),
      JSON.stringify({
        autoResumeLimitedThreads: autoResume,
        defaultModelSelection: { instanceId: provider, model: this.model },
        providerInstances: Object.fromEntries([
          ...(this.hasOtherInstance ? [["other", otherInstance]] : []),
          ...others.map((driver) => [
            driver,
            driver === provider
              ? {
                  driver,
                  enabled: true,
                  environment,
                  ...(provider === "codex" &&
                    codexKey !== "env" && {
                      config: { homePath: config, shadowHomePath: shadow },
                    }),
                }
              : { driver, enabled: false },
          ]),
        ]),
      }),
    );
  }

  get model() {
    return this.options.provider === "codex" ? "gpt-6.3-astra" : "claude-sonnet-5-6";
  }

  async start() {
    const port = await freePort();
    const log = NodeFS.openSync(NodePath.join(this.home, "server.log"), "a");
    const runtime = NodePath.join(this.home, "t3/userdata/server-runtime.json");
    NodeFS.rmSync(runtime, { force: true });
    this.#server = NodeChildProcess.spawn(
      process.execPath,
      [
        "apps/server/src/bin.ts",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--base-dir",
        NodePath.join(this.home, "t3"),
        "--no-browser",
      ],
      { cwd: this.#app, env: this.#env, stdio: ["ignore", log, log], detached: true },
    );
    await until("the server listens", () => NodeFS.existsSync(runtime));
    this.note("server up");
  }

  async kill() {
    const server = this.#server;
    if (server === undefined || server.exitCode !== null) return;
    const ended = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await Promise.race([ended, NodeTimersPromises.setTimeout(20_000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    this.note("server stopped");
  }

  cli(...args: ReadonlyArray<string>) {
    return new Promise<string>((resolve, reject) =>
      NodeChildProcess.execFile(
        process.execPath,
        ["apps/server/src/bin.ts", ...args, "--base-dir", NodePath.join(this.home, "t3")],
        { cwd: this.#app, env: this.#env },
        (error, stdout, stderr) =>
          error ? reject(new Error(`${args[0]} ${args[1]}: ${stdout}${stderr}`)) : resolve(stdout),
      ),
    );
  }

  get #state() {
    return NodePath.join(this.home, "t3/userdata");
  }

  async useKeys(gatewayBudget: { readonly managingThreadId?: string }) {
    const file = NodePath.join(this.#state, "settings.json");
    const settings = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    const budget = { ...settings.gatewayBudget, url: this.gateway.url, ...gatewayBudget };
    NodeFS.writeFileSync(file, JSON.stringify({ ...settings, gatewayBudget: budget }));
    await NodeTimersPromises.setTimeout(1500);
  }

  async putKeyFiles() {
    const files = { "gateway-user.key": USER_KEY, "gateway-spare.key": SPARE_KEY };
    for (const [name, key] of Object.entries(files))
      NodeFS.writeFileSync(NodePath.join(this.#state, name), `${key}\n`, { mode: 0o600 });
    await until("the server took the key files", () =>
      Object.keys(files).every((name) => !NodeFS.existsSync(NodePath.join(this.#state, name))),
    );
  }

  filesWith(key: string) {
    const found = NodeChildProcess.spawnSync("grep", ["-rlaF", key, this.home], {
      encoding: "utf8",
    });
    return found.stdout.split("\n").filter(Boolean);
  }

  async type(threadId: string, text: string, mode = "start_immediately") {
    await this.dispatch({
      type: "message.dispatch",
      threadId,
      messageId: `message:${NodeCrypto.randomUUID()}`,
      text,
      attachments: [],
      dispatchMode: { type: mode },
      createdBy: "user",
      creationSource: "web",
    });
  }

  async dispatch(command: Record<string, unknown>) {
    const token = (await this.cli("auth", "session", "issue", "--token-only")).trim();
    const { origin } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(this.#state, "server-runtime.json"), "utf8"),
    );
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
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.dispatchCommand",
          payload: { commandId: `command:${NodeCrypto.randomUUID()}`, ...command },
          headers: [],
        }),
      ),
    );
    socket.addEventListener("message", ({ data }) => {
      for (const message of [JSON.parse(String(data))].flat()) {
        if (message._tag !== "Exit") continue;
        if (message.exit._tag === "Success") answer.resolve(message.exit.value);
        else answer.reject(new Error(JSON.stringify(message.exit).slice(0, 600)));
      }
    });
    await answer.promise.finally(() => socket.close());
  }

  close(forecastMs = FORECAST_MS) {
    this.gateway.close(forecastMs, this.options.cause);
  }

  async startRoot(instance: string = this.options.provider) {
    const project = NodePath.join(this.home, "project");
    await this.cli("project", "add", project, "--title", "demo");
    for (let tries = 0; ; tries++) {
      try {
        await this.cli(
          "thread",
          "start",
          project,
          `${roleMark("R")} Do the work of R.`,
          "--title",
          "R",
          "--provider",
          instance,
          "--model",
          this.model,
          "--json",
        );
        return;
      } catch (error) {
        if (tries === 20) throw error;
        await NodeTimersPromises.setTimeout(1000);
      }
    }
  }

  #rows<Row>(query: string): ReadonlyArray<Row> {
    const db = new NodeSqlite.DatabaseSync(NodePath.join(this.home, "t3/userdata/statev2.sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare(query).all() as unknown as ReadonlyArray<Row>;
    } finally {
      db.close();
    }
  }

  threadOf(role: string) {
    const [row] = this.#rows<{ thread_id: string }>(
      `SELECT thread_id FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.title') = '${role}'`,
    );
    if (row === undefined) throw new Error(`No thread titled ${role}`);
    return row.thread_id;
  }

  runs(): ReadonlyArray<RunRow> {
    const rows = this.#rows<{
      title: string;
      thread_id: string;
      run: string;
      message: string | null;
      error: string | null;
    }>(`
      SELECT json_extract(t.payload_json, '$.title') AS title, r.thread_id, r.payload_json AS run,
        (SELECT m.payload_json FROM orchestration_v2_projection_messages m
          WHERE m.message_id = json_extract(r.payload_json, '$.userMessageId')) AS message,
        (SELECT i.payload_json FROM orchestration_v2_projection_turn_items i
          WHERE i.run_id = r.run_id AND i.type = 'error' ORDER BY i.ordinal DESC LIMIT 1) AS error
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      ORDER BY title, r.ordinal`);
    return rows.map(({ title, thread_id, run, message, error }) => {
      const ran = JSON.parse(run);
      const sent = message === null ? {} : JSON.parse(message);
      const failure = error === null ? null : JSON.parse(error).failure;
      return {
        role: title,
        threadId: thread_id,
        ordinal: ran.ordinal,
        status: ran.status,
        held: ran.queueHeld === true,
        key: ran.gatewayKey ?? "own",
        startedAt: ran.startedAt,
        completedAt: ran.completedAt,
        text: String(sent.text ?? "").replaceAll(/\s+/gu, " "),
        by: `${sent.createdBy}/${sent.creationSource}${sent.delegatedCompletion ? "/childResult" : ""}`,
        failure,
        failureText: failure?.message ?? null,
      };
    });
  }

  tasks() {
    return this.#rows<{ payload_json: string }>(
      `SELECT payload_json FROM orchestration_v2_projection_subagents`,
    ).map(({ payload_json }) => {
      const { title, status, completionDelivery, result } = JSON.parse(payload_json);
      return {
        title,
        status,
        delivery: completionDelivery?.state,
        result: String(result ?? "").slice(0, 400),
      };
    });
  }

  resultsTo(role: string) {
    return this.#rows<{ text: string }>(
      `SELECT json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_messages
       WHERE thread_id = '${this.threadOf(role)}' AND json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL`,
    ).map(({ text }) => text);
  }

  timesOf(when: "start" | "end") {
    const notes = NodeFS.readFileSync(this.gateway.piecesFile, "utf8").split("\n");
    return new Map(
      this.gateway.pieces.map((name) => [
        name,
        notes.filter((note) => note === `${when} ${name}`).length,
      ]),
    );
  }

  piecesWith(isWanted: (starts: number, ends: number) => boolean) {
    const ends = this.timesOf("end");
    return [...this.timesOf("start")].flatMap(([name, starts]) =>
      isWanted(starts, ends.get(name) ?? 0) ? [name] : [],
    );
  }

  recovery() {
    return this.#rows<{ title: string; recovery: string | null }>(
      `SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.limitRecovery') AS recovery FROM orchestration_v2_projection_threads ORDER BY title`,
    );
  }

  #since(iso: string | null) {
    return iso === null ? "-" : `${((Date.parse(iso) - this.startedAt) / 1000).toFixed(1)}s`;
  }

  report(when: string) {
    console.log(`\n--- ${when}`);
    for (const run of this.runs()) {
      const failure = run.failure
        ? ` | ${run.failure.class}${run.failure.outage ? `/${run.failure.outage}` : ""} reset ${this.#since(run.failure.resetAt ?? null)} "${run.failureText?.slice(0, 150)}"`
        : "";
      console.log(
        `${run.role.padEnd(3)}#${run.ordinal} ${run.status}${run.held ? " HELD" : ""} ${this.#since(run.startedAt)}..${this.#since(run.completedAt)} by ${run.by} "${run.text.slice(0, 110)}"${failure}`,
      );
    }
    console.log("tasks", JSON.stringify(this.tasks()));
    console.log("recovery", JSON.stringify(this.recovery()));
    for (const role of [...this.gateway.roles, "none"]) {
      const calls = this.gateway.callsOf(role);
      const refused = calls.filter(({ status }) => status !== 200);
      const at = ({ at: ms }: { readonly at: number }) => ((ms - this.startedAt) / 1000).toFixed(1);
      const heard = [...(this.gateway.heard.get(role) ?? [])].join("\n");
      const results = [
        ...new Set(heard.match(/\b(?:B\d+ result: built|C report: pieces are in)/gu)),
      ];
      console.log(
        `calls ${role.padEnd(4)} ok ${calls.length - refused.length} refused ${refused.length} [${refused.map(at).join(", ")}] steps left ${this.gateway.left(role)} last: ${calls.at(-1)?.answered ?? "-"} @${calls.at(-1) ? at(calls.at(-1)!) : "-"} knows [${results.join(", ")}]`,
      );
    }
  }

  async end() {
    await this.kill();
    this.gateway.stop();
    if (this.options.keepBodies) return this.note(`kept ${this.home}`);
    NodeFS.rmSync(this.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const delegate = (role: string): Step => ({ do: "delegate", role });
const work = (seconds?: number): Step =>
  seconds === undefined ? { do: "work" } : { do: "work", seconds };
const piece = (name: string, seconds = 3): Step => ({ do: "piece", name, seconds });
const say = (text: string, thenClose = false): Step => ({ do: "say", text, thenClose });

const allWorking = (gateway: FakeBudgetGateway) => {
  gateway.play("R", [delegate("C"), work(), say("R report: all done")]);
  gateway.play("C", [delegate("B1"), delegate("B2"), work(), say("C report: pieces are in")]);
  gateway.play("B1", [work(), say("B1 result: built")]);
  gateway.play("B2", [work(), say("B2 result: built")]);
};

const parentsWaiting = (gateway: FakeBudgetGateway, builderSeconds = 2) => {
  gateway.play("R", [delegate("C"), say("R waits for C"), say("R report: all done")]);
  gateway.play("C", [
    delegate("B1"),
    delegate("B2"),
    say("C waits for the builders"),
    say("C read one result"),
    say("C report: pieces are in"),
  ]);
  gateway.play("B1", [work(), say("B1 result: built")]);
  gateway.play("B2", [work(builderSeconds), say("B2 result: built")]);
};

const releaseAll = (gateway: FakeBudgetGateway) =>
  gateway.roles.forEach((role) => gateway.release(role));

const working = (gateway: FakeBudgetGateway, roles: ReadonlyArray<string>) =>
  until(`${roles.join(", ")} work`, () =>
    roles.every(
      (role) => gateway.callsOf(role).filter((call) => call.answered === "work").length >= 2,
    ),
  );

const watch = async (machine: Machine, what: string, ms: number) => {
  await NodeTimersPromises.setTimeout(ms);
  machine.report(what);
};

const closeAndOpen = async (machine: Machine, closedMs = FORECAST_MS + 5_000) => {
  machine.note("budget closed");
  await watch(machine, "closed", closedMs);
  releaseAll(machine.gateway);
  machine.gateway.open();
  machine.note("budget open");
  await watch(machine, "open", WATCH_MS);
};

const usedUpLogin = async (machine: Machine, closedBy: ClosedBy) => {
  allWorking(machine.gateway);
  await machine.startRoot();
  await working(machine.gateway, ROLES);
  machine.gateway.close(FORECAST_MS * 4, closedBy);
  machine.note("login used up, budget empty");
  await watch(machine, "login used up, budget empty", 15_000);
  machine.gateway.openBudgetAlone();
  machine.note("budget open, login still used up");
  await watch(machine, "budget open, login still used up", WATCH_MS);
};

const ended = (machine: Machine, role: string, count: number, status = "completed") =>
  machine.runs().filter((run) => run.role === role && run.status === status).length >= count;

const taskOf = (machine: Machine, role: string) =>
  machine.tasks().filter(({ title }) => title === role);

const hasFailed = (machine: Machine, role: string) =>
  taskOf(machine, role).some(({ status }) => status === "failed");

const heardBy = (machine: Machine, role: string) =>
  [...(machine.gateway.heard.get(role) ?? [])].join("\n");

const limitPasses = (machine: Machine) =>
  machine.options.cause === "error"
    ? Promise.resolve()
    : until("the limit is over", () => Date.now() > machine.gateway.opensAt + 2_000, 120_000);

const toldAboveOnce = async (machine: Machine, above: string, stopped: string) => {
  if (machine.options.firstApp !== undefined) {
    await NodeTimersPromises.setTimeout(10_000);
    machine.check(`before the restart ${above} hears nothing`, !hasFailed(machine, stopped));
    await machine.restart();
  }
  await until(`${above} is told`, () => hasFailed(machine, stopped), 30_000);
  await until(
    `${above} reads it`,
    () => taskOf(machine, stopped)[0]?.delivery === "delivered",
    120_000,
  );
  machine.report(`${above} was told of ${stopped}`);
  const wakes = () =>
    machine.runs().filter(({ role, by }) => role === above && by.endsWith("/childResult")).length;
  const wakesBefore = wakes();
  machine.check(`${above} was told once`, wakesBefore === 1);
  await machine.restart();
  await NodeTimersPromises.setTimeout(8_000);
  machine.check(`a restart does not tell ${above} again`, wakes() === wakesBefore);
};

const piecesOnce = async (
  machine: Machine,
  {
    closings,
    restart,
  }: { readonly closings: number; readonly restart?: "once they stopped" | "while they run" },
) => {
  const { gateway } = machine;
  const builders = ["B1", "B2", "B3", "B4"];
  gateway.play("R", [delegate("C"), say("R waits for C"), say("R report: all done")]);
  gateway.play("C", [
    ...builders.map(delegate),
    piece("C.1"),
    say("C waits for the builders"),
    say("C report: pieces are in"),
  ]);
  for (const role of builders)
    gateway.play(role, [
      piece(`${role}.1`),
      piece(`${role}.2`, 5),
      piece(`${role}.3`, 5),
      say(`${role} result: built`),
    ]);
  const cutOff: Array<string> = [];
  await machine.startRoot();
  for (let closing = 1; closing <= closings; closing++) {
    const awaited = `B2.${closing + 1}`;
    await until(`${awaited} runs`, () => (machine.timesOf("start").get(awaited) ?? 0) > 0, 150_000);
    machine.close();
    const running = machine.piecesWith((starts, ends) => starts > ends);
    machine.note(`budget closed while these ran: ${running.join(", ")}`);
    machine.check(`closing ${closing}: a piece ran when the refusal came`, running.length > 0);
    if (restart === "while they run") {
      cutOff.push(...running);
      await machine.restart();
    }
    if (restart === "once they stopped") {
      await until(
        "they have ended",
        () => machine.piecesWith((starts, ends) => starts > ends).length === 0,
      );
      await until("the builders stopped", () =>
        builders.every((role) => ended(machine, role, closing, "failed")),
      );
      await machine.restart();
    }
    await until("the first time given", () => Date.now() > gateway.opensAt - 1_000, 120_000);
    machine.report(`closed, ${closing}`);
    gateway.open();
    machine.note("budget open");
  }
  await until(
    "every piece has ended",
    () => machine.piecesWith((_, ends) => ends === 0).length === 0,
    180_000,
  );
  await NodeTimersPromises.setTimeout(10_000);
  machine.report("all pieces have ended");
  const again = machine
    .piecesWith((starts, ends) => starts !== 1 || ends !== 1)
    .filter((name) => !cutOff.includes(name));
  const others = cutOff.length > 0 ? "every piece the restart left alone" : "every piece";
  machine.check(
    `${others} ran once${again.length > 0 ? `, but ${again.join(", ")}` : ""}`,
    again.length === 0,
  );
  if (machine.options.provider === "codex")
    machine.check(
      "T3 asks for the budgets with the instance's own key alone",
      [...gateway.budgetsAskedWith].join() === OWN_KEY,
    );
  if (cutOff.length === 0) return;
  machine.check(
    "a piece the restart cut off ran twice at most",
    !machine.piecesWith((starts) => starts > 2).some((name) => cutOff.includes(name)),
  );
  machine.check(
    "every task is completed",
    machine.tasks().every(({ status }) => status === "completed"),
  );
  const toldC = machine.resultsTo("C").join("\n");
  machine.check(
    "C hears each builder's result once, and of no failure",
    builders.every((role) => toldC.split(`${role} result: built`).length === 2) &&
      !/\[(?:failed|cancelled|interrupted)\]/u.test(toldC),
  );
};

const cases: Record<string, (machine: Machine) => Promise<void>> = {
  keys: async (machine) => {
    const { gateway } = machine;
    const own = OWN_KEY;
    let seen = 0;
    const turnCalls = (role: string) =>
      gateway
        .callsOf(role)
        .filter(({ at, answered }) => at > seen && !answered.includes("Fake title"));
    const turn = async (what: string, key: string, role: string, answer: string) => {
      await until(what, () => turnCalls(role).some(({ answered }) => answered.includes(answer)));
      const keys = new Set(turnCalls(role).map((call) => call.key));
      machine.check(`${what}: ${[...keys].join(", ")}`, keys.size === 1 && keys.has(key));
      await until(`${what} has ended`, () =>
        machine.runs().every(({ status }) => !["starting", "running", "queued"].includes(status)),
      );
      seen = Date.now();
    };
    const byAgent = (threadId: string, text: string) =>
      machine.cli("thread", "send", threadId, text);
    gateway.closedKey = own;
    gateway.play("R", [say("first answer")]);
    await machine.useKeys({});
    await machine.putKeyFiles();
    await machine.startRoot();
    await turn("an agent's thread, first turn", own, "R", "first answer");
    const root = machine.threadOf("R");
    await machine.restart();
    await byAgent(root, "More work.");
    await turn("resumed after a restart", own, "R", "nothing left");

    machine.close();
    await byAgent(root, "Work while the budget is closed.");
    await until("the budget stopped it", () => machine.runs().at(-1)?.failure != null);
    seen = Date.now();
    await machine.type(root, "A person types.");
    await turn("the user's first line, at once", USER_KEY, "R", "nothing left");
    machine.check(
      "in the same conversation",
      [...(gateway.heard.get("R") ?? [])].some((text) => text.includes("More work.")),
    );
    await until("T3 has asked for the agents itself", () =>
      gateway.callsOf("none").some(({ key, answered }) => key === own && answered === "refused"),
    );

    gateway.play("R", [
      say("first answer"),
      { do: "native", role: "N" },
      delegate("C"),
      say("both at work"),
    ]);
    gateway.play("N", [say("helped")]);
    gateway.play("C", [say("built")]);
    await machine.type(root, "Get help.");
    const isCodex = machine.options.provider === "codex";
    const nativeThreads = () =>
      new Set(
        gateway.callsOf("R").flatMap(({ at, nativeThread }) => (at > seen ? [nativeThread] : [])),
      );
    await until("the native helper asked", () =>
      isCodex ? nativeThreads().size === 2 : gateway.callsOf("N").length > 0,
    );
    await until("the child waits", () =>
      machine.runs().some(({ role, status }) => role === "C" && status === "starting"),
    );
    const keysOf = (role: string) => [...new Set(gateway.callsOf(role).map(({ key }) => key))];
    const waiting = keysOf("C").length;
    machine.gateway.open();
    await until("the child asked", () => gateway.callsOf("C").length > 0, FORECAST_MS + 15_000);
    machine.check("its child waited for the agents' budget, while it went on", waiting === 0);
    await turn("the thread with a native helper and a child", USER_KEY, "R", "both at work");
    if (!isCodex)
      machine.check(`its native helper: ${keysOf("N").join()}`, keysOf("N").join() === USER_KEY);
    machine.check(`its child: ${keysOf("C").join()}`, keysOf("C").join() === own);

    await machine.type(root, "/compact");
    await until("it compacted", () => machine.runs().at(-1)?.text.includes("/compact") === true);
    await turn("compaction", USER_KEY, "R", "say");

    gateway.play("F", []);
    const fork = `thread:${NodeCrypto.randomUUID()}`;
    await machine.dispatch({
      type: "thread.fork",
      sourceThreadId: root,
      targetThreadId: fork,
      sourcePoint: { type: "latest_stable" },
      title: "Fork",
      createdBy: "user",
      creationSource: "web",
    });
    await machine.type(fork, `${roleMark("F")} Go another way.`);
    await turn("the user's fork", USER_KEY, isCodex ? "R" : "F", "say");

    await machine.useKeys({ managingThreadId: root });
    gateway.play("R", [delegate("B1"), { do: "launch", role: "L" }, say("long work started")]);
    gateway.play("L", [say("a thread of its own")]);
    gateway.play("B1", [say("built slowly")]);
    await machine.type(root, `${roleMark("R")} Start the long work.`);
    await until("the long work asked", () => gateway.callsOf("B1").length > 0);
    await turn("the managing thread", USER_KEY, "R", "long work started");
    machine.check(`its child: ${keysOf("B1").join()}`, keysOf("B1").join() === SPARE_KEY);
    await until("the thread it launched asked", () => gateway.callsOf("L").length > 0);
    machine.check(`a thread it launched: ${keysOf("L").join()}`, keysOf("L").join() === SPARE_KEY);
    seen = Date.now();
    await machine.type(machine.threadOf("B1"), "A person types here.");
    await turn("a line of the user in the long work", SPARE_KEY, "B1", "nothing left");

    for (const key of [USER_KEY, SPARE_KEY]) {
      const files = machine.filesWith(key).map((file) => NodePath.relative(machine.home, file));
      console.log(`files with ${key}:`, files);
      machine.check(
        `${key} is in the secret store alone`,
        files.every((file) => file.includes("secrets/")),
      );
    }
  },
  keysMoved: async (machine) => {
    const { gateway } = machine;
    gateway.play("R", [say("first answer")]);
    await machine.useKeys({});
    await machine.putKeyFiles();
    await machine.startRoot("other");
    await until("the first turn ended", () => ended(machine, "R", 1));
    const root = machine.threadOf("R");
    const last = () => gateway.callsOf("R").findLast(({ answered }) => !answered.includes("Fake"));
    machine.check(`on the other instance: ${last()?.key}`, last()?.key === OTHER_INSTANCES_KEY);
    const home = ["--provider", machine.options.provider, "--model", machine.model];
    await machine.cli("thread", "configure", root, ...home);
    await machine.type(root, "A person types after the move.");
    await until("the second turn ended", () => ended(machine, "R", 2));
    machine.check(`after the move: ${last()?.key}`, last()?.key === USER_KEY);
    machine.check(
      `in its own conversation: ${last()?.answered}`,
      last()?.answered.includes("nothing left") === true,
    );
    const heard = [...(gateway.heard.get("R") ?? [])].join("\n");
    machine.check("not from a summary", !/handed? ?off|summary|earlier in this/iu.test(heard));
  },
  keysCompactFirst: async (machine) => {
    const { gateway } = machine;
    gateway.play("R", [say("first answer")]);
    await machine.useKeys({});
    await machine.putKeyFiles();
    await machine.startRoot();
    await until("the first turn ended", () => ended(machine, "R", 1));
    const before = gateway.callsOf("R").length;
    await machine.type(machine.threadOf("R"), "/compact");
    await until("the compaction ended", () => ended(machine, "R", 2));
    const calls = gateway.callsOf("R").slice(before);
    const keys = [...new Set(calls.map(({ key }) => key))];
    machine.check(`${calls.length} calls to compact: ${keys.join()}`, keys.join() === USER_KEY);
  },
  keysBehindWork: async (machine) => {
    const { gateway } = machine;
    gateway.play("R", [
      { do: "background", name: "slow", seconds: 25 },
      say("it runs in the background"),
    ]);
    await machine.useKeys({});
    await machine.putKeyFiles();
    await machine.startRoot();
    await until("turn 1 ended", () => ended(machine, "R", 1));
    const root = machine.threadOf("R");
    const lastKey = () => gateway.callsOf("R").at(-1)?.key;
    await machine.type(root, "A person types.");
    await until("turn 2 ended", () => ended(machine, "R", 2));
    machine.check(`beside the running command: ${lastKey()}`, lastKey() === OWN_KEY);
    await until("the command ended", () => machine.timesOf("end").get("slow") === 1, 60_000);
    await NodeTimersPromises.setTimeout(6_000);
    await until("all is quiet", () => machine.runs().every(({ status }) => status === "completed"));
    await machine.type(root, "And again.");
    await until(
      "the last turn ended",
      () =>
        machine.runs().at(-1)?.text.includes("And again") === true &&
        machine.runs().at(-1)?.status === "completed",
    );
    machine.check(`after it: ${lastKey()}`, lastKey() === USER_KEY);
    machine.check("the command ran once, to its end", machine.timesOf("start").get("slow") === 1);
  },
  keysBehindRefusal: async (machine) => {
    const { gateway } = machine;
    gateway.closedKey = OWN_KEY;
    gateway.play("R", [
      { do: "background", name: "slow", seconds: 25 },
      work(3),
      say("never said"),
    ]);
    await machine.useKeys({});
    await machine.putKeyFiles();
    await machine.startRoot();
    await until("the command started", () => machine.timesOf("start").get("slow") === 1);
    const root = machine.threadOf("R");
    await machine.type(root, "This line waits.", "queue_after_active");
    machine.close(FORECAST_MS * 4);
    await until("turn 1 was refused", () => ended(machine, "R", 1, "failed"));
    gateway.release("R");
    const before = gateway.callsOf("R").length;
    await machine.type(root, "A person types.");
    const lineOf = (text: string) => machine.runs().find((run) => run.text.includes(text));
    await until("the command ended", () => machine.timesOf("end").get("slow") === 1, 60_000);
    const typed = lineOf("A person types");
    machine.check(
      `beside the running command: ${typed?.key}, ${typed?.status}`,
      typed?.key === "own" && typed.status === "failed",
    );
    machine.check(
      "no call on the user's key yet",
      gateway
        .callsOf("R")
        .slice(before)
        .every(({ key }) => key === OWN_KEY),
    );
    await until("the waiting line ran", () => lineOf("This line waits")?.status === "completed");
    const waited = gateway.callsOf("R").at(-1)?.key;
    machine.check(`the line that waited, after it: ${waited}`, waited === USER_KEY);
    machine.check("the command ran once, to its end", machine.timesOf("start").get("slow") === 1);
  },
  midTurn: async (machine) => {
    allWorking(machine.gateway);
    await machine.startRoot();
    await working(machine.gateway, ROLES);
    machine.close();
    await closeAndOpen(machine);
  },
  wokenThenRefused: async (machine) => {
    parentsWaiting(machine.gateway, 25);
    machine.gateway.play("B1", [work(), say("B1 result: built", true)]);
    machine.gateway.closeAfterSay = () => machine.close();
    await machine.startRoot();
    await until(
      "C and R wait",
      () => machine.gateway.left("C") === 2 && machine.gateway.left("R") === 1,
    );
    await until("B2 works", () => machine.gateway.callsOf("B2").length > 0);
    await NodeTimersPromises.setTimeout(5_000);
    machine.gateway.release("B1");
    await until("the budget is closed", () => machine.gateway.isClosed);
    await closeAndOpen(machine);
  },
  childrenRefused: async (machine) => {
    parentsWaiting(machine.gateway);
    await machine.startRoot();
    await until(
      "C and R wait",
      () => machine.gateway.left("C") === 2 && machine.gateway.left("R") === 1,
    );
    await working(machine.gateway, ["B1", "B2"]);
    await NodeTimersPromises.setTimeout(5_000);
    machine.close();
    await closeAndOpen(machine);
  },
  reportRefused: async (machine) => {
    parentsWaiting(machine.gateway);
    machine.gateway.play("C", [
      delegate("B1"),
      say("C waits for the builder"),
      say("C report: pieces are in", true),
    ]);
    machine.gateway.closeAfterSay = () => machine.close();
    await machine.startRoot();
    await until(
      "C and R wait",
      () => machine.gateway.left("C") === 1 && machine.gateway.left("R") === 1,
    );
    await working(machine.gateway, ["B1"]);
    await NodeTimersPromises.setTimeout(5_000);
    releaseAll(machine.gateway);
    await until("the budget is closed", () => machine.gateway.isClosed);
    await closeAndOpen(machine);
  },
  messages: async (machine) => {
    allWorking(machine.gateway);
    await machine.startRoot();
    await working(machine.gateway, ROLES);
    await machine.cli("thread", "send", machine.threadOf("B1"), "[[queued-before]] also do this");
    machine.close();
    machine.note("budget closed");
    await NodeTimersPromises.setTimeout(20_000);
    for (const role of ["R", "C"])
      await machine.cli("thread", "send", machine.threadOf(role), `[[sent-while-closed]] ${role}`);
    await closeAndOpen(machine, 45_000);
    for (const role of ROLES) {
      const heard = [...(machine.gateway.heard.get(role) ?? [])].join("\n");
      console.log(
        `heard ${role}: queued-before ${heard.includes("[[queued-before]]")}, sent-while-closed ${heard.includes("[[sent-while-closed]]")}`,
      );
    }
  },
  swarm: async (machine) => {
    const builders = Array.from({ length: 8 }, (_, index) => `B${index + 1}`);
    machine.gateway.play("R", [delegate("C"), work(), say("R report: all done")]);
    machine.gateway.play("C", [...builders.map(delegate), work(), say("C report: pieces are in")]);
    for (const role of builders) machine.gateway.play(role, [work(), say(`${role} result: built`)]);
    await machine.startRoot();
    await working(machine.gateway, ["R", "C", ...builders]);
    machine.close();
    await closeAndOpen(machine, 55_000);
  },
  restart: async (machine) => {
    allWorking(machine.gateway);
    await machine.startRoot();
    await working(machine.gateway, ROLES);
    machine.close();
    machine.note("budget closed");
    await watch(machine, "closed, before the restart", 20_000);
    await machine.kill();
    await machine.start();
    await closeAndOpen(machine, 45_000);
  },
  openLate: async (machine) => {
    allWorking(machine.gateway);
    await machine.startRoot();
    await working(machine.gateway, ROLES);
    machine.close();
    await closeAndOpen(machine, FORECAST_MS + 40_000);
  },
  pieces: (machine) => piecesOnce(machine, { closings: 1 }),
  piecesRestart: (machine) => piecesOnce(machine, { closings: 1, restart: "once they stopped" }),
  piecesCutOff: (machine) => piecesOnce(machine, { closings: 1, restart: "while they run" }),
  piecesTwoClosings: (machine) => piecesOnce(machine, { closings: 2 }),
  repeatedPiece: async (machine) => {
    const { gateway } = machine;
    gateway.play("R", [piece("R.1", 1), piece("R.2", 4), say("R report: all done")]);
    await machine.startRoot();
    await until("the second piece runs", () => (machine.timesOf("start").get("R.2") ?? 0) > 0);
    gateway.forgetWhatWasSaid("R");
    await until("the turn ends", () => ended(machine, "R", 1), 60_000);
    machine.check(
      "the count shows the piece that ran twice, and only that one",
      machine.piecesWith((starts) => starts > 1).join() === "R.1",
    );
  },
  queuedMessage: async (machine) => {
    const { gateway } = machine;
    gateway.play("R", [delegate("C"), say("R waits for C"), say("R report: all done")]);
    gateway.play("C", [
      delegate("B1"),
      say("C waits for the builder"),
      say("C report: the builder stopped"),
      say("C report: the builder is done"),
    ]);
    gateway.play("B1", [work(), say("B1 result: built"), say("B1 result: the rest too")]);
    await machine.startRoot();
    await until("C and R wait", () => ended(machine, "C", 1) && ended(machine, "R", 1));
    await working(gateway, ["B1"]);
    await machine.cli("thread", "send", machine.threadOf("B1"), "[[queued-before]] also do this");
    await NodeTimersPromises.setTimeout(4_000);
    machine.check(
      "a working child with a queued message is not told as failed",
      !hasFailed(machine, "B1"),
    );
    machine.check("its message waits", ended(machine, "B1", 1, "queued"));
    gateway.refuse(["B1"], FORECAST_MS, machine.options.cause);
    await until("B1 stops", () => ended(machine, "B1", 1, "failed"));
    await toldAboveOnce(machine, "C", "B1");
    machine.check(
      "the parent reads that a message waits",
      taskOf(machine, "B1")[0]?.result.includes("1 message") === true,
    );
    machine.check("the message is still there", ended(machine, "B1", 1, "queued"));
    gateway.accept("B1");
    gateway.release("B1");
    await limitPasses(machine);
    await machine.cli("thread", "send", machine.threadOf("B1"), "[[go-on]] go on");
    await until(
      "B1 reads both",
      () => heardBy(machine, "B1").includes("[[queued-before]]"),
      90_000,
    );
    machine.check("the child went on", heardBy(machine, "B1").includes("[[go-on]]"));
    await until("B1 ends", () => ended(machine, "B1", 2), 60_000);
    machine.report("the child went on");
  },
  unreadResult: async (machine) => {
    const { gateway } = machine;
    const builders = ["B1", "B2"];
    gateway.play("R", [delegate("C"), say("R waits for C"), say("R report: all done")]);
    gateway.play("C", [
      ...builders.map(delegate),
      say("C waits for the builders"),
      say("C report: pieces are in"),
    ]);
    for (const role of builders) gateway.play(role, [work(1), say(`${role} result: built`)]);
    gateway.holdLastAnswer("B1");
    await machine.startRoot();
    await until("C and R wait", () => ended(machine, "C", 1) && ended(machine, "R", 1));
    await working(gateway, builders);
    await machine.restart(machine.firstApp);
    gateway.release("B1");
    await until("B1 is about to answer", () =>
      gateway.callsOf("B1").some(({ answered }) => answered === "say: B1 result: built"),
    );
    gateway.refuse(["C"], FORECAST_MS, machine.options.cause);
    const sent = machine.cli("thread", "send", machine.threadOf("C"), "[[more]] and this");
    await until("C starts its next turn", () => ended(machine, "C", 1, "starting"));
    gateway.sendLastAnswer("B1");
    await sent;
    await until("C stops", () => ended(machine, "C", 1, "failed"));
    await NodeTimersPromises.setTimeout(4_000);
    machine.check("B1's result waits in C's queue", ended(machine, "C", 1, "queued"));
    machine.check(
      "a stopped thread whose builder still works is not told as failed",
      !hasFailed(machine, "C"),
    );
    gateway.release("B2");
    await until("B2 ends", () => ended(machine, "B2", 1));
    await toldAboveOnce(machine, "R", "C");
    machine.check(
      "the thread above reads that results wait",
      taskOf(machine, "C")[0]?.result.includes("2 results") === true,
    );
    gateway.accept("C");
    await limitPasses(machine);
    await machine.cli("thread", "send", machine.threadOf("C"), "[[go-on]] go on");
    await until(
      "C reads both results",
      () => builders.every((role) => heardBy(machine, "C").includes(`${role} result: built`)),
      90_000,
    );
    machine.check("the stopped thread went on", heardBy(machine, "C").includes("[[go-on]]"));
    machine.report("the stopped thread went on");
  },
  loginUsedUp: (machine) => usedUpLogin(machine, "login"),
  listedLoginUsedUp: (machine) => usedUpLogin(machine, "listedLogin"),
  openEarly: async (machine) => {
    allWorking(machine.gateway);
    await machine.startRoot();
    await working(machine.gateway, ROLES);
    machine.gateway.close(FORECAST_MS * 3);
    await closeAndOpen(machine, 30_000);
  },
};

const args = process.argv.slice(2);
const valueOf = (flag: string) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args.splice(at, 2)[1];
};
const has = (flag: string) => {
  const at = args.indexOf(flag);
  return at !== -1 && args.splice(at, 1).length === 1;
};
const cause = valueOf("--cause") ?? "budget";
const firstApp = valueOf("--first-app");
const codexKey = valueOf("--codex-key") ?? "env";
const options: Options = {
  cause: CAUSES.find((known) => known === cause) ?? "budget",
  app: NodePath.resolve(valueOf("--app") ?? NodePath.join(import.meta.dirname, "..")),
  firstApp: firstApp === undefined ? undefined : NodePath.resolve(firstApp),
  provider: valueOf("--provider") === "codex" ? "codex" : "claudeAgent",
  codexKey: CODEX_KEYS.find((known) => known === codexKey) ?? "env",
  autoResume: has("--auto-resume"),
  keepBodies: has("--keep-bodies"),
};
if (args.length === 0 || args.some((name) => cases[name] === undefined)) {
  console.log(HELP);
  process.exit(1);
}
for (const name of args) {
  const machine = new Machine(options);
  machine.hasOtherInstance = name === "keysMoved";
  const stop = () => void machine.end().finally(() => process.exit(1));
  process.once("SIGINT", stop).once("SIGTERM", stop);
  console.log(
    `\n=== ${name} ${options.provider} ${options.cause}${options.autoResume ? " auto-resume" : ""} ${machine.home}`,
  );
  try {
    await machine.prepare();
    await machine.start();
    await cases[name]!(machine);
  } catch (error) {
    console.log(`FAILED ${String(error)}`);
    machine.report("at the failure");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    await machine.end();
  }
}
