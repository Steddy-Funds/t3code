import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerSettingsPatch,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";

import { freePort } from "../metrics/core/run.ts";
import { run } from "../scenarios/shell.ts";

export class GateError extends Schema.TaggedError<GateError>()("GateError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const AGENT = "gateAgent";
const MODEL = "gate";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

export type GateStep =
  | {
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly as?: string;
    }
  | { readonly waitFor: string };

export const until = <A, E, R>(
  what: string,
  look: Effect.Effect<A | null, E, R>,
  within: Duration.Input = Duration.seconds(30),
) =>
  look.pipe(
    Effect.filterOrFail(
      (found) => found !== null,
      () => new GateError({ message: "not yet" }),
    ),
    Effect.map((found) => found as A),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(200)) }),
    Effect.timeoutOrElse({
      duration: within,
      orElse: () =>
        look.pipe(
          Effect.exit,
          Effect.flatMap(
            (last) => new GateError({ message: `never happened: ${what} (last look: ${last})` }),
          ),
        ),
    }),
  );

const PromptLine = Schema.Struct({ sessionId: Schema.String, prompt: Schema.String });
const AnswerLine = Schema.Struct({ as: Schema.String, answer: Schema.Unknown });

export const makeMachine = Effect.fn("mailboxGate.makeMachine")(function* (options: {
  readonly name: string;
  readonly label: string;
  readonly checkout: string;
  readonly directory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const node = yield* HostProcess.ExecutablePath;
  const host = yield* HostProcess.Environment;
  const gateScope = yield* Effect.scope;

  const home = path.join(options.directory, options.name);
  const project = path.join(home, "project");
  const baseDir = path.join(home, "t3");
  const stateDir = path.join(baseDir, "userdata");
  const promptLog = path.join(home, "prompts.ndjson");
  const answerLog = path.join(home, "answers.ndjson");
  const summaries = path.join(home, "summaries.ndjson");
  const settingsFile = path.join(stateDir, "settings.json");
  const serverDir = path.join(options.checkout, "apps/server");
  yield* fs.makeDirectory(project, { recursive: true });
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.writeFileString(promptLog, "");
  yield* fs.writeFileString(answerLog, "");
  yield* fs.writeFileString(summaries, "");
  yield* fs.writeFileString(path.join(project, "README.md"), `# ${options.name}\n`);
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    ["-c", "user.email=gate@t3.codes", "-c", "user.name=gate", "commit", "-qm", "init"],
  ]) {
    yield* run("git", args, { cwd: project });
  }
  yield* fs.writeFileString(
    settingsFile,
    encodeJson({
      linkedEnvironmentsEnabled: true,
      textGenerationModelSelection: { instanceId: AGENT, model: MODEL },
      providerInstances: {
        [AGENT]: {
          driver: "acpRegistry",
          displayName: "Mailbox gate",
          config: {
            source: "local",
            commandPath: node,
            commandArgs: [
              path.join(options.checkout, "scripts/mailbox-gate/gate-agent.ts"),
              promptLog,
              answerLog,
              summaries,
            ],
          },
        },
      },
    }),
  );

  const env = {
    PATH: host.PATH,
    LANG: "C.UTF-8",
    HOME: home,
    OTEL_SDK_DISABLED: "true",
    T3CODE_DEV_SEED: "0",
    T3CODE_ENVIRONMENT_LABEL: options.label,
    T3CODE_NO_BROWSER: "1",
  };
  const port = yield* freePort;
  const origin = `http://127.0.0.1:${port}`;
  const running = yield* Ref.make<{
    readonly child: ChildProcessSpawner.ChildProcessHandle;
    readonly scope: Scope.Closeable;
  } | null>(null);
  const log = yield* Ref.make("");

  const end = Effect.fn("mailboxGate.end")(function* (signal: "SIGTERM" | "SIGKILL") {
    const current = yield* Ref.getAndSet(running, null);
    if (current === null) return;
    yield* current.child.kill({ killSignal: signal }).pipe(Effect.ignore);
    yield* current.child.exitCode.pipe(Effect.timeout(Duration.seconds(20)), Effect.ignore);
    yield* Scope.close(current.scope, Exit.void);
  });

  const launch = Effect.gen(function* () {
    const scope = yield* Scope.fork(gateScope);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          node,
          [
            "src/bin.ts",
            "serve",
            "--base-dir",
            baseDir,
            "--port",
            `${port}`,
            "--host",
            "127.0.0.1",
            project,
          ],
          {
            cwd: serverDir,
            env,
            extendEnv: false,
            forceKillAfter: Duration.seconds(10),
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        ),
      )
      .pipe(Scope.provide(scope));
    yield* Ref.set(running, { child, scope });
    yield* Stream.merge(child.stdout, child.stderr).pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) => Ref.update(log, (text) => (text + chunk).slice(-200_000))),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const recorded = fs.readFileString(path.join(stateDir, "server-runtime.json")).pipe(
      Effect.flatMap(decodeJson(Schema.Struct({ pid: Schema.Int }))),
      Effect.map(({ pid }) => (pid === Number(child.pid) ? pid : null)),
    );
    yield* until(`${options.name} starts`, recorded, Duration.seconds(120)).pipe(
      Effect.raceFirst(
        child.exitCode.pipe(
          Effect.flatMap(
            (code) => new GateError({ message: `${options.name} exited with ${code}` }),
          ),
        ),
      ),
    );
    yield* http.get(`${origin}/.well-known/t3/environment`);
  });
  yield* Effect.addFinalizer(() => end("SIGTERM"));

  const cli = Effect.fn("mailboxGate.cli")(function* (args: ReadonlyArray<string>) {
    const { stdout } = yield* run(node, ["src/bin.ts", ...args, "--base-dir", baseDir], {
      cwd: serverDir,
      env,
    });
    return stdout.trim();
  });

  yield* launch;
  yield* cli(["project", "add", project]).pipe(Effect.ignore);
  const token = yield* cli(["auth", "session", "issue", "--token-only"]);
  const { environmentId, label } = yield* http.get(`${origin}/.well-known/t3/environment`).pipe(
    Effect.flatMap((response) => response.text),
    Effect.flatMap(
      decodeJson(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
    ),
  );

  const client = Effect.gen(function* () {
    const { ticket } = yield* http
      .execute(
        HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      )
      .pipe(
        Effect.flatMap((response) => response.text),
        Effect.flatMap(decodeJson(Schema.Struct({ ticket: Schema.String }))),
      );
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Socket.layerWebSocket(
            `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
          ),
        ),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
    return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  });

  const modelIsListed = until(
    `${options.name} lists the gate's model`,
    Effect.scoped(Effect.flatMap(client, (rpc) => rpc["server.getConfig"]({}))).pipe(
      Effect.map(
        ({ providers }) =>
          providers
            .find(({ instanceId }) => instanceId === AGENT)
            ?.models.find(({ slug }) => slug === MODEL) ?? null,
      ),
    ),
    Duration.seconds(60),
  );
  yield* modelIsListed;

  const lines = <S extends Schema.Top>(file: string, schema: S) =>
    fs.readFileString(file).pipe(
      Effect.flatMap((text) =>
        Effect.forEach(
          text.split("\n").filter((line) => line.length > 0),
          (line) => decodeJson(schema)(line),
        ),
      ),
    );

  const memory = Effect.gen(function* () {
    const { pid } = yield* Ref.get(running).pipe(
      Effect.flatMap((current) =>
        current === null
          ? new GateError({ message: `${options.name} isn't running` })
          : Effect.succeed({ pid: Number(current.child.pid) }),
      ),
    );
    const mebibytes = (name: string) =>
      fs.readFileString(`/proc/${pid}/status`).pipe(
        Effect.map((status) => {
          const found = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(status)?.[1];
          return Math.round(Number(found) / 1024);
        }),
      );
    yield* fs.writeFileString(`/proc/${pid}/clear_refs`, "5");
    const before = yield* mebibytes("VmRSS");
    return { before, peak: mebibytes("VmHWM") };
  });

  const database = <A, E>(
    look: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
    { readonly = true }: { readonly readonly?: boolean } = {},
  ) =>
    SqlClient.SqlClient.pipe(
      Effect.flatMap(look),
      Effect.provide(
        NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite"), readonly }),
      ),
    );

  const said = (steps: ReadonlyArray<GateStep>) => `gate: ${encodeJson(steps)}`;
  const saidOnceReminded = (steps: ReadonlyArray<GateStep>) =>
    `gate once reminded: ${encodeJson(steps)}`;

  return {
    name: options.name,
    origin,
    environmentId,
    label,
    home,
    stateDir,
    project,
    start: Effect.andThen(launch, modelIsListed),
    stop: end("SIGTERM"),
    kill: end("SIGKILL"),
    log: Ref.get(log),
    cli,
    client,
    database,
    said,
    saidOnceReminded,
    memory,
    updateSettings: (patch: ServerSettingsPatch) =>
      Effect.scoped(Effect.flatMap(client, (rpc) => rpc["server.updateSettings"]({ patch }))),
    changeSettingsFile: (patch: Record<string, unknown>) =>
      fs.readFileString(settingsFile).pipe(
        Effect.flatMap(decodeJson(Schema.Record(Schema.String, Schema.Unknown))),
        Effect.flatMap((settings) =>
          fs.writeFileString(settingsFile, encodeJson({ ...settings, ...patch })),
        ),
      ),
    summarizes: (title: string, summary: { readonly title: string; readonly message: string }) =>
      fs.writeFileString(summaries, `${encodeJson({ of: title, summary })}\n`, { flag: "a" }),
    prompts: lines(promptLog, PromptLine),
    answers: lines(answerLog, AnswerLine),
    startThread: (title: string, steps: ReadonlyArray<GateStep>) =>
      cli([
        "thread",
        "start",
        "--provider",
        AGENT,
        "--model",
        MODEL,
        "--title",
        title,
        project,
        said(steps),
      ]),
  };
});

export type Machine = Effect.Success<ReturnType<typeof makeMachine>>;
