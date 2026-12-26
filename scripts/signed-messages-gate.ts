#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProviderInstanceId,
  type SignedRosterEntry,
  type SignedStatement,
  Signer,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createPendingAttachmentId } from "../apps/server/src/attachmentStore.ts";
import { buildSignedBytes, signedBlock } from "@t3tools/shared/signedText";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import * as DesktopEnvironment from "../apps/desktop/src/app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../apps/desktop/src/electron/ElectronSafeStorage.ts";
import * as OpenPgpDriver from "../apps/desktop/src/identity/OpenPgpDriver.ts";
import * as SigningKeys from "../apps/desktop/src/identity/SigningKeys.ts";
import * as TouchId from "../apps/desktop/src/identity/TouchId.ts";
import { freePort } from "./metrics/core/run.ts";
import { run } from "./scenarios/shell.ts";

class GateError extends Schema.TaggedError<GateError>()("GateError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const AGENT = "gateAgent";
const MODEL = "gate";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

const fail = (message: string, seen?: unknown) =>
  new GateError({
    message: seen === undefined ? message : `${message} (saw ${JSON.stringify(seen)})`,
  });

const ensure = (what: string, holds: boolean, seen?: unknown) =>
  holds ? Effect.void : Effect.fail(fail(what, seen));

const until = Effect.fn("signedMessagesGate.until")(function* <A, E, R>(
  what: string,
  look: Effect.Effect<A | null, E, R>,
  within: Duration.Input = Duration.seconds(30),
) {
  const last = yield* Ref.make<string>("no attempt completed");
  return yield* look.pipe(
    Effect.tap((found) => Ref.set(last, found === null ? "null" : "matched")),
    Effect.tapError((error) => Ref.set(last, `error: ${String(error)}`)),
    Effect.filterOrFail(
      (found) => found !== null,
      () => new GateError({ message: "not yet" }),
    ),
    Effect.map((found) => found as A),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(200)) }),
    Effect.timeoutOrElse({
      duration: within,
      orElse: () =>
        Ref.get(last).pipe(
          Effect.flatMap((seen) =>
            Effect.fail(new GateError({ message: `timed out: ${what} (last: ${seen})` })),
          ),
        ),
    }),
  );
});

const PromptLine = Schema.Struct({ sessionId: Schema.String, prompt: Schema.String });
const AnswerLine = Schema.Struct({ as: Schema.String, answer: Schema.Unknown });

const makeSigningKeys = (stateDir: string, path: Path.Path) => {
  const prefix = Buffer.from("GATE::");
  const safeStorageLayer = Layer.succeed(
    ElectronSafeStorage.ElectronSafeStorage,
    ElectronSafeStorage.ElectronSafeStorage.of({
      isEncryptionAvailable: Effect.succeed(true),
      selectedStorageBackend: Effect.succeedNone,
      encryptString: Effect.fn("ElectronSafeStorage.ElectronSafeStorage.encryptString")(
        (plaintext: string) =>
          Effect.succeed(Buffer.concat([prefix, Buffer.from(plaintext).reverse()])),
      ),
      decryptString: Effect.fn("ElectronSafeStorage.ElectronSafeStorage.decryptString")(
        (ciphertext: Uint8Array) =>
          Effect.succeed(
            Buffer.from(ciphertext.subarray(prefix.length)).reverse().toString("utf8"),
          ),
      ),
    }),
  );
  const touchIdLayer = Layer.succeed(
    TouchId.TouchId,
    TouchId.TouchId.of({
      authorize: Effect.fn("TouchId.TouchId.authorize")(() => Effect.void),
    }),
  );
  const desktopEnvLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
    path,
    stateDir,
    platform: "darwin",
    isDevelopment: false,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  return SigningKeys.SigningKeys.pipe(
    Effect.provide(
      SigningKeys.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            desktopEnvLayer,
            safeStorageLayer,
            touchIdLayer,
            OpenPgpDriver.layer,
            NodeServices.layer,
          ),
        ),
      ),
    ),
  );
};

const runGpg = Effect.fn("signedMessagesGate.runGpg")(function* (input: {
  readonly args: ReadonlyArray<string>;
  readonly gnupgHome: string;
  readonly stdinText?: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const host = yield* HostProcess.Environment;
  const cmd = ChildProcess.make("gpg", [...input.args], {
    env: {
      GNUPGHOME: input.gnupgHome,
      LC_ALL: "C",
      PATH: host.PATH ?? "/usr/bin:/bin:/usr/local/bin",
    },
    extendEnv: false,
    stdin:
      input.stdinText !== undefined
        ? Stream.make(new TextEncoder().encode(input.stdinText))
        : "ignore",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  );
});

const hexSha256 = (bytes: Uint8Array) =>
  Effect.promise(async () => {
    const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  });

const makeBuiltServer = Effect.fn("signedMessagesGate.makeBuiltServer")(function* (options: {
  readonly name: string;
  readonly checkout: string;
  readonly directory: string;
  readonly binPath: string;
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
  const serverDir = path.join(options.checkout, "apps/server");

  yield* fs.makeDirectory(project, { recursive: true });
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.writeFileString(promptLog, "");
  yield* fs.writeFileString(answerLog, "");
  yield* fs.writeFileString(path.join(project, "README.md"), `# ${options.name}\n`);
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    ["-c", "user.email=gate@t3.codes", "-c", "user.name=gate", "commit", "-qm", "init"],
  ]) {
    yield* run("git", args, { cwd: project });
  }
  yield* fs.writeFileString(
    path.join(stateDir, "settings.json"),
    encodeJson({
      linkedEnvironmentsEnabled: true,
      providerInstances: {
        [AGENT]: {
          driver: "acpRegistry",
          displayName: "Signed gate",
          config: {
            source: "local",
            commandPath: node,
            commandArgs: [
              path.join(options.checkout, "scripts/mailbox-gate/gate-agent.ts"),
              promptLog,
              answerLog,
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
    T3CODE_NO_BROWSER: "1",
  };
  const port = yield* freePort;
  const origin = `http://127.0.0.1:${port}`;
  const running = yield* Ref.make<{
    readonly child: ChildProcessSpawner.ChildProcessHandle;
    readonly scope: Scope.Closeable;
  } | null>(null);
  const log = yield* Ref.make("");

  const end = Effect.fn("signedMessagesGate.end")(function* (signal: "SIGTERM" | "SIGKILL") {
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
            options.binPath,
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
      Effect.orElseSucceed(() => null),
    );
    yield* until(`${options.name} starts`, recorded, Duration.seconds(90)).pipe(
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

  const cli = Effect.fn("signedMessagesGate.cli")(function* (args: ReadonlyArray<string>) {
    const { stdout } = yield* run(node, [options.binPath, ...args, "--base-dir", baseDir], {
      cwd: serverDir,
      env,
    });
    return stdout.trim();
  });

  yield* launch;
  yield* cli(["project", "add", project]).pipe(Effect.ignore);
  const token = yield* cli(["auth", "session", "issue", "--token-only"]);
  const envDesc = yield* http.get(`${origin}/.well-known/t3/environment`).pipe(
    Effect.flatMap((response) => response.text),
    Effect.flatMap(
      decodeJson(
        Schema.Struct({
          environmentId: EnvironmentId,
          label: Schema.String,
          capabilities: Schema.Struct({
            signedMessages: Schema.optional(Schema.Boolean),
          }),
        }),
      ),
    ),
  );
  yield* ensure(
    `${options.name} advertises signedMessages`,
    envDesc.capabilities.signedMessages === true,
    envDesc.capabilities,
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

  const rpc = <A, E, R>(fn: (c: Effect.Success<typeof client>) => Effect.Effect<A, E, R>) =>
    Effect.scoped(Effect.flatMap(client, fn));

  const modelIsListed = until(
    `${options.name} lists gateAgent`,
    rpc((c) => c["server.getConfig"]({})).pipe(
      Effect.map(
        ({ providers }) =>
          providers
            .find(({ instanceId }) => instanceId === AGENT)
            ?.models.find(({ slug }) => slug === MODEL) ?? null,
      ),
      Effect.orElseSucceed(() => null),
    ),
    Duration.seconds(60),
  );
  yield* modelIsListed;

  const snapshot = yield* rpc((c) => c["orchestration.getArchivedShellSnapshot"]({}));
  const projectRecord = snapshot.projects.find((p) => p.workspaceRoot === project);
  if (!projectRecord) {
    return yield* fail(`project not found in ${options.name} snapshot`, snapshot.projects);
  }

  const lines = <S extends Schema.Top>(file: string, schema: S) =>
    fs.readFileString(file).pipe(
      Effect.flatMap((text) =>
        Effect.forEach(
          text.split("\n").filter((line) => line.length > 0),
          (line) => decodeJson(schema)(line),
        ),
      ),
    );

  return {
    name: options.name,
    origin,
    environmentId: envDesc.environmentId,
    projectId: projectRecord.id,
    project,
    stateDir,
    cli,
    rpc,
    log: Ref.get(log),
    prompts: lines(promptLog, PromptLine),
    answers: lines(answerLog, AnswerLine),
    stop: end("SIGTERM"),
    start: Effect.andThen(launch, modelIsListed),
  };
});

type Server = Effect.Success<ReturnType<typeof makeBuiltServer>>;

const decodePairingCode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const linkServers = Effect.fn("signedMessagesGate.linkServers")(function* (
  from: Server,
  to: Server,
) {
  const issued = yield* to.cli(["auth", "pairing", "create", "--json"]);
  const { credential } = yield* decodePairingCode(issued);
  yield* from.cli(["environment", "link", to.origin, "--pairing-code", credential]);
});

const signWithKeys = Effect.fn("signedMessagesGate.signWithKeys")(function* (
  keys: SigningKeys.SigningKeys["Service"],
  statement: SignedStatement,
  text: string,
  fingerprint?: string,
) {
  const result = yield* keys.signMessage({
    statement,
    text,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  });
  if (result.is !== "signed") {
    return yield* fail("SigningKeys.signMessage did not sign", result);
  }
  return { statement, armored: result.armored };
});

const createThread = (server: Server, threadId: ThreadId, title: string) =>
  server.rpc((c) =>
    c["orchestration.dispatchCommand"]({
      type: "thread.create",
      commandId: CommandId.make(`cmd:create:${threadId}`),
      threadId,
      projectId: server.projectId,
      title,
      modelSelection: {
        instanceId: ProviderInstanceId.make(AGENT),
        model: MODEL,
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

const waitIdle = (server: Server, threadId: ThreadId) =>
  until(
    `thread ${threadId} idle on ${server.name}`,
    server
      .rpc((c) => c["orchestration.getThreadProjection"]({ threadId, fields: ["runs"] }))
      .pipe(
        Effect.map((proj) =>
          proj.runs.length > 0 &&
          proj.runs.every(
            (r) =>
              r.status === "completed" ||
              r.status === "failed" ||
              r.status === "cancelled" ||
              r.status === "rolled_back",
          )
            ? proj
            : null,
        ),
        Effect.orElseSucceed(() => null),
      ),
    Duration.seconds(45),
  );

const runGate = Effect.fn("signedMessagesGate.run")(function* (flags: {
  readonly directory: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const binPath = path.join(checkout, "apps/server/dist/bin.mjs");
  const binExists = yield* fs.exists(binPath);
  if (!binExists) {
    return yield* fail(
      `Built server bundle not found at ${binPath}. Run "vp run --filter t3 build:bundle" first.`,
    );
  }

  const parent = Option.getOrElse(flags.directory, () =>
    path.join(checkout, ".t3/signed-messages-gate"),
  );
  yield* fs.makeDirectory(parent, { recursive: true });
  const directory = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: "run-" });

  const gnupgHome = path.join(directory, "gnupg");
  yield* fs.makeDirectory(gnupgHome, { recursive: true, mode: 0o700 });
  yield* Effect.addFinalizer(() =>
    run("gpgconf", ["--homedir", gnupgHome, "--kill", "all"]).pipe(Effect.ignore),
  );

  const macStateDir = path.join(directory, "mac-signing-keys");
  yield* fs.makeDirectory(macStateDir, { recursive: true });
  const signingKeys = yield* makeSigningKeys(macStateDir, path);

  const tomasStateDir = path.join(directory, "tomas-signing-keys");
  yield* fs.makeDirectory(tomasStateDir, { recursive: true });
  const tomasKeys = yield* makeSigningKeys(tomasStateDir, path);

  const [alpha, beta] = yield* Effect.all(
    [
      makeBuiltServer({ name: "alpha", checkout, directory, binPath }),
      makeBuiltServer({ name: "beta", checkout, directory, binPath }),
    ],
    { concurrency: "unbounded" },
  );

  const dumpLogsOnError = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    eff.pipe(
      Effect.tapError(() =>
        Effect.forEach([alpha, beta], (srv) =>
          Effect.gen(function* () {
            yield* Console.error(`--- ${srv.name} log ---\n${(yield* srv.log).slice(-3_000)}`);
          }),
        ),
      ),
    );

  return yield* dumpLogsOnError(
    Effect.gen(function* () {
      yield* linkServers(alpha, beta);
      yield* linkServers(beta, alpha);

      const elenaKey = yield* signingKeys.createKey({
        person: "Elena Vance",
        github: "elena-vance-gate",
        setAsDefault: true,
      });
      const elenaSigner = Signer.make("github:elena-vance-gate");

      const pinInput = {
        person: "Elena Vance",
        github: ["elena-vance-gate"],
        role: "person" as const,
        publicKey: elenaKey.publicKey,
      };
      const rosterA = yield* alpha.rpc((c) => c["identity.pinFirst"](pinInput));
      const rosterB = yield* beta.rpc((c) => c["identity.pinFirst"](pinInput));
      yield* ensure(
        "Elena pinned on alpha & beta",
        rosterA.keys.length === 1 && rosterB.keys.length === 1,
      );
      yield* signingKeys.syncLocalRoster(rosterA.log);

      const gpgImport = yield* runGpg({
        args: ["--batch", "--import"],
        gnupgHome,
        stdinText: elenaKey.publicKey,
      });
      yield* ensure("gpg --import succeeded", gpgImport.exitCode === 0, gpgImport.stderr);

      const t1 = ThreadId.make("thread:gate-1");
      yield* createThread(alpha, t1, "Gate 1 thread");
      const toA1 = { environmentId: alpha.environmentId, threadId: t1 };

      const vectorText = "- leading dash line\r\nsecond line with emoji 🚀🔒\nthird line";
      const m1Id = MessageId.make("msg:gate-1-vector");
      const m1Stmt: SignedStatement = {
        version: 1,
        signers: [elenaSigner],
        to: toA1,
        id: m1Id,
        date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
        kind: "message",
        files: [],
      };
      const m1Sub = yield* signWithKeys(signingKeys, m1Stmt, vectorText);
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-1-vector"),
          messageId: m1Id,
          threadId: t1,
          createdBy: "user",
          creationSource: "web",
          text: vectorText,
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: m1Sub,
        }),
      );

      const fileBytes = new TextEncoder().encode("release-manifest: v42\n");
      const fileSha = yield* hexSha256(fileBytes);
      const attId = ChatAttachmentId.make(createPendingAttachmentId(".txt")!);
      yield* fs.makeDirectory(path.join(alpha.stateDir, "attachments"), { recursive: true });
      yield* fs.writeFile(path.join(alpha.stateDir, "attachments", `${attId}.txt`), fileBytes);

      const m1FileId = MessageId.make("msg:gate-1-file");
      const m1FileStmt: SignedStatement = {
        version: 1,
        signers: [elenaSigner],
        to: toA1,
        id: m1FileId,
        date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
        kind: "message",
        files: [
          { sha256: fileSha as SignedStatement["files"][number]["sha256"], name: "manifest.txt" },
        ],
      };
      const m1FileSub = yield* signWithKeys(signingKeys, m1FileStmt, "");
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-1-file"),
          messageId: m1FileId,
          threadId: t1,
          createdBy: "user",
          creationSource: "web",
          text: "",
          attachments: [
            {
              type: "file",
              id: attId,
              name: "manifest.txt",
              mimeType: "text/plain",
              sizeBytes: fileBytes.byteLength,
            },
          ],
          dispatchMode: { type: "defer_start" },
          signature: m1FileSub,
        }),
      );

      const proj1 = yield* alpha.rpc((c) =>
        c["orchestration.getThreadProjection"]({ threadId: t1, fields: ["messages"] }),
      );
      const storedM1 = proj1.messages.find((m) => m.id === m1Id);
      const storedM1File = proj1.messages.find((m) => m.id === m1FileId);
      yield* ensure(
        "Gate 1 vector valid on server",
        storedM1?.signature?.verdict.is === "valid" && storedM1.text === vectorText,
        storedM1?.signature?.verdict,
      );
      yield* ensure(
        "Gate 1 empty+file valid on server",
        storedM1File?.signature?.verdict.is === "valid",
        storedM1File?.signature?.verdict,
      );

      const sigBlock1 = yield* alpha.rpc((c) =>
        c["identity.getSignedBlock"]({ threadId: t1, messageId: m1Id, format: "sig" }),
      );
      const gpgBlock1 = yield* alpha.rpc((c) =>
        c["identity.getSignedBlock"]({ threadId: t1, messageId: m1Id, format: "gpg" }),
      );
      const roundTripped1 = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: { carried: sigBlock1.block } }),
      );
      yield* ensure(
        "Gate 1 <sig> round-trip valid",
        roundTripped1.found === "original" &&
          roundTripped1.signature?.verdict.is === "valid" &&
          roundTripped1.text === vectorText,
        roundTripped1,
      );

      const gpgPayloadPath = path.join(directory, "vector.payload");
      const gpgSigPath = path.join(directory, "vector.asc");
      const gpgFilePayloadPath = path.join(directory, "file.payload");
      const gpgFileSigPath = path.join(directory, "file.asc");
      yield* fs.writeFile(gpgPayloadPath, buildSignedBytes(m1Stmt, vectorText));
      yield* fs.writeFileString(gpgSigPath, m1Sub.armored);
      yield* fs.writeFile(gpgFilePayloadPath, buildSignedBytes(m1FileStmt, ""));
      yield* fs.writeFileString(gpgFileSigPath, m1FileSub.armored);

      const gpgVec = yield* runGpg({
        args: ["--batch", "--status-fd", "1", "--verify", gpgSigPath, gpgPayloadPath],
        gnupgHome,
      });
      const gpgFile = yield* runGpg({
        args: ["--batch", "--status-fd", "1", "--verify", gpgFileSigPath, gpgFilePayloadPath],
        gnupgHome,
      });
      const gpgClear = yield* runGpg({
        args: ["--batch", "--status-fd", "1", "--verify"],
        gnupgHome,
        stdinText: gpgBlock1.block,
      });
      yield* ensure(
        "Gate 1 gpg --verify vector",
        gpgVec.exitCode === 0 && gpgVec.stdout.includes("VALIDSIG"),
        gpgVec,
      );
      yield* ensure(
        "Gate 1 gpg --verify empty+file",
        gpgFile.exitCode === 0 && gpgFile.stdout.includes("VALIDSIG"),
        gpgFile,
      );
      yield* ensure(
        "Gate 1 gpg --verify clearsigned block",
        gpgClear.exitCode === 0 && gpgClear.stdout.includes("VALIDSIG"),
        gpgClear,
      );
      yield* Console.log(
        "GATE 1  PASS  real SigningKeys vector (-, CRLF, emoji, empty+file) valid on server, <sig> round-trip, and gpg --verify",
      );

      const t2 = ThreadId.make("thread:gate-2");
      yield* createThread(alpha, t2, "Gate 2 thread");
      const toA2 = { environmentId: alpha.environmentId, threadId: t2 };

      const mismatchId = MessageId.make("msg:gate-2-mismatch");
      const mismatchSub = yield* signWithKeys(
        signingKeys,
        {
          version: 1,
          signers: [elenaSigner],
          to: toA2,
          id: mismatchId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [],
        },
        "Deploy release A",
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-mismatch"),
          messageId: mismatchId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "Deploy release B",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: mismatchSub,
        }),
      );

      const badAttId = ChatAttachmentId.make(createPendingAttachmentId(".txt")!);
      yield* fs.writeFile(
        path.join(alpha.stateDir, "attachments", `${badAttId}.txt`),
        new TextEncoder().encode("tampered bytes\n"),
      );
      const fileChangedId = MessageId.make("msg:gate-2-file-changed");
      const fileChangedSub = yield* signWithKeys(
        signingKeys,
        {
          version: 1,
          signers: [elenaSigner],
          to: toA2,
          id: fileChangedId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [
            { sha256: fileSha as SignedStatement["files"][number]["sha256"], name: "manifest.txt" },
          ],
        },
        "",
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-file-changed"),
          messageId: fileChangedId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "",
          attachments: [
            {
              type: "file",
              id: badAttId,
              name: "manifest.txt",
              mimeType: "text/plain",
              sizeBytes: 15,
            },
          ],
          dispatchMode: { type: "defer_start" },
          signature: fileChangedSub,
        }),
      );

      const wrongAddrId = MessageId.make("msg:gate-2-wrong-addr");
      const wrongAddrSub = yield* signWithKeys(
        signingKeys,
        {
          version: 1,
          signers: [elenaSigner],
          to: toA1,
          id: wrongAddrId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [],
        },
        "Wrong thread target",
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-wrong-addr"),
          messageId: wrongAddrId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "Wrong thread target",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: wrongAddrSub,
        }),
      );

      const replayOrigId = MessageId.make("msg:gate-2-replay-orig");
      const replaySub = yield* signWithKeys(
        signingKeys,
        {
          version: 1,
          signers: [elenaSigner],
          to: toA2,
          id: replayOrigId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [],
        },
        "Replay check",
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-replay-1"),
          messageId: replayOrigId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "Replay check",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: replaySub,
        }),
      );
      const replayDupId = MessageId.make("msg:gate-2-replay-dup");
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-replay-2"),
          messageId: replayDupId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "Replay check",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: replaySub,
        }),
      );

      const tomasKey = yield* tomasKeys.createKey({
        person: "Tomas Rivera",
        github: "tomas-rivera-gate",
        setAsDefault: true,
      });
      const tomasSigner = Signer.make("github:tomas-rivera-gate");
      const unknownId = MessageId.make("msg:gate-2-unknown");
      const unknownSub = yield* signWithKeys(
        tomasKeys,
        {
          version: 1,
          signers: [tomasSigner],
          to: toA2,
          id: unknownId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [],
        },
        "From Tomas before pinning",
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-unknown"),
          messageId: unknownId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "From Tomas before pinning",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: unknownSub,
        }),
      );

      const proj2BeforePin = yield* alpha.rpc((c) =>
        c["orchestration.getThreadProjection"]({ threadId: t2, fields: ["messages"] }),
      );
      const verdictOf = (msgs: typeof proj2BeforePin.messages, id: MessageId) =>
        msgs.find((m) => m.id === id)?.signature?.verdict;

      yield* ensure(
        "Gate 2 mismatch",
        verdictOf(proj2BeforePin.messages, mismatchId)?.is === "bad" &&
          (verdictOf(proj2BeforePin.messages, mismatchId) as { why?: string }).why === "mismatch",
        verdictOf(proj2BeforePin.messages, mismatchId),
      );
      yield* ensure(
        "Gate 2 file_changed",
        verdictOf(proj2BeforePin.messages, fileChangedId)?.is === "bad" &&
          (verdictOf(proj2BeforePin.messages, fileChangedId) as { why?: string }).why ===
            "file_changed",
        verdictOf(proj2BeforePin.messages, fileChangedId),
      );
      yield* ensure(
        "Gate 2 wrong_address",
        verdictOf(proj2BeforePin.messages, wrongAddrId)?.is === "bad" &&
          (verdictOf(proj2BeforePin.messages, wrongAddrId) as { why?: string }).why ===
            "wrong_address",
        verdictOf(proj2BeforePin.messages, wrongAddrId),
      );
      yield* ensure(
        "Gate 2 reused",
        verdictOf(proj2BeforePin.messages, replayDupId)?.is === "bad" &&
          (verdictOf(proj2BeforePin.messages, replayDupId) as { why?: string }).why === "reused",
        verdictOf(proj2BeforePin.messages, replayDupId),
      );
      yield* ensure(
        "Gate 2 unknown_key before pin",
        verdictOf(proj2BeforePin.messages, unknownId)?.is === "unknown_key",
        verdictOf(proj2BeforePin.messages, unknownId),
      );

      const addTomasRes = yield* signingKeys.signRosterEntry({
        kind: "key-add",
        person: "Tomas Rivera",
        github: ["tomas-rivera-gate"],
        role: "person",
        publicKey: tomasKey.publicKey,
      });
      if (addTomasRes.is !== "signed") {
        return yield* fail("Could not sign Tomas key-add", addTomasRes);
      }
      yield* alpha.rpc((c) => c["identity.appendRosterEntry"]({ entry: addTomasRes.entry }));
      yield* signingKeys.syncLocalRoster([addTomasRes.entry]);

      yield* until(
        "unknown_key rechecks to valid after Tomas pinned",
        alpha
          .rpc((c) =>
            c["orchestration.getThreadProjection"]({ threadId: t2, fields: ["messages"] }),
          )
          .pipe(
            Effect.map((proj) =>
              verdictOf(proj.messages, unknownId)?.is === "valid" ? true : null,
            ),
            Effect.orElseSucceed(() => null),
          ),
        Duration.seconds(15),
      );

      const removeTomasAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + 200),
      );
      const removeTomasRes = yield* signingKeys.signRosterEntry({
        kind: "key-remove",
        person: "Tomas Rivera",
        github: ["tomas-rivera-gate"],
        role: "person",
        publicKey: tomasKey.publicKey,
        createdAt: removeTomasAt,
      });
      if (removeTomasRes.is !== "signed") {
        return yield* fail("Could not sign Tomas key-remove", removeTomasRes);
      }
      yield* alpha.rpc((c) => c["identity.appendRosterEntry"]({ entry: removeTomasRes.entry }));
      yield* signingKeys.syncLocalRoster([removeTomasRes.entry]);

      const removedKeyMsgId = MessageId.make("msg:gate-2-key-removed");
      const removedKeySub = yield* signWithKeys(
        tomasKeys,
        {
          version: 1,
          signers: [tomasSigner],
          to: toA2,
          id: removedKeyMsgId,
          date: DateTime.formatIso(
            DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + 1_000),
          ),
          kind: "message",
          files: [],
        },
        "After Tomas key removed",
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-2-key-removed"),
          messageId: removedKeyMsgId,
          threadId: t2,
          createdBy: "user",
          creationSource: "web",
          text: "After Tomas key removed",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: removedKeySub,
        }),
      );
      const proj2AfterRemove = yield* alpha.rpc((c) =>
        c["orchestration.getThreadProjection"]({ threadId: t2, fields: ["messages"] }),
      );
      const removedVerdict = verdictOf(proj2AfterRemove.messages, removedKeyMsgId);
      yield* ensure(
        "Gate 2 key_removed",
        removedVerdict?.is === "bad" && removedVerdict.why === "key_removed",
        removedVerdict,
      );
      yield* Console.log(
        "GATE 2  PASS  rejected mismatch, file_changed, wrong_address, reused, key_removed; unknown_key became valid on pin",
      );

      const t4 = ThreadId.make("thread:gate-4-origin");
      yield* createThread(alpha, t4, "Gate 4 origin");
      const toA4 = { environmentId: alpha.environmentId, threadId: t4 };
      const originMsgId = MessageId.make("msg:gate-4-elena");
      const originText = "Approve rollout of service-alpha.\n- keep canary at 5%";
      const originSub = yield* signWithKeys(
        signingKeys,
        {
          version: 1,
          signers: [elenaSigner],
          to: toA4,
          id: originMsgId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [],
        },
        originText,
      );
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-4-elena"),
          messageId: originMsgId,
          threadId: t4,
          createdBy: "user",
          creationSource: "web",
          text: originText,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          signature: originSub,
        }),
      );
      yield* waitIdle(alpha, t4);

      const delegateAs = `delegate-${yield* Effect.flatMap(SecureRandom.SecureRandom, (r) => r.uuidV4())}`;
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-4-delegate"),
          messageId: MessageId.make("msg:gate-4-delegate"),
          threadId: t4,
          createdBy: "user",
          creationSource: "web",
          text: `gate: ${encodeJson([
            {
              tool: "delegate_task",
              arguments: {
                task: "Carry Elena's approval to beta.",
                quotes: [{ messageId: originMsgId }],
                target: {
                  environmentId: beta.environmentId,
                  projectId: beta.projectId,
                  providerInstanceId: AGENT,
                  model: MODEL,
                },
                mode: "async",
              },
              as: delegateAs,
            },
          ])}`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        }),
      );

      const delegateAns = yield* until(
        "delegate_task returns childThreadId",
        alpha.answers.pipe(
          Effect.map((all) => all.find((each) => each.as === delegateAs)?.answer ?? null),
        ),
        Duration.seconds(45),
      );
      const parseMcpObject = (raw: unknown): Record<string, unknown> | null => {
        if (Array.isArray(raw)) {
          const textItem = raw.find(
            (item): item is { readonly type: "text"; readonly text: string } =>
              typeof item === "object" &&
              item !== null &&
              (item as { readonly type?: unknown }).type === "text" &&
              typeof (item as { readonly text?: unknown }).text === "string",
          );
          if (textItem) {
            try {
              const parsed = JSON.parse(textItem.text);
              return typeof parsed === "object" && parsed !== null
                ? (parsed as Record<string, unknown>)
                : null;
            } catch {
              return null;
            }
          }
        }
        return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
      };
      const parsedDelegate = parseMcpObject(delegateAns);
      const remoteChild = parsedDelegate?.remoteChild as
        | { readonly threadId?: unknown }
        | undefined;
      const childThreadId = remoteChild?.threadId ?? parsedDelegate?.childThreadId;
      yield* ensure(
        "Gate 4 delegate_task returned childThreadId",
        typeof childThreadId === "string" && childThreadId.length > 0,
        delegateAns,
      );
      const betaChildThreadId = ThreadId.make(childThreadId as string);
      yield* waitIdle(beta, betaChildThreadId);

      const betaPrompts = yield* until(
        "beta subagent received prompt",
        beta.prompts.pipe(
          Effect.map(
            (list) =>
              list.find((p) => p.prompt.includes("Approve rollout of service-alpha.")) ?? null,
          ),
        ),
        Duration.seconds(30),
      );
      yield* ensure(
        "Gate 4 beta subagent prompt includes whole signed text and Elena attribution",
        betaPrompts.prompt.includes("Approve rollout of service-alpha.") &&
          betaPrompts.prompt.includes("- keep canary at 5%") &&
          betaPrompts.prompt.includes("Elena Vance"),
        betaPrompts.prompt,
      );

      const betaChildProj = yield* beta.rpc((c) =>
        c["orchestration.getThreadProjection"]({
          threadId: betaChildThreadId,
          fields: ["messages"],
        }),
      );
      const betaQuoteRecord = betaChildProj.messages
        .flatMap((m) => m.context?.records ?? [])
        .find((r) => r.kind === "quote");
      yield* ensure(
        "Gate 4 child thread quote points to first original on alpha",
        betaQuoteRecord !== undefined &&
          betaQuoteRecord.kind === "quote" &&
          "request" in betaQuoteRecord &&
          "messageId" in betaQuoteRecord.request &&
          betaQuoteRecord.request.messageId === originMsgId &&
          betaQuoteRecord.request.threadId === t4 &&
          betaQuoteRecord.request.environmentId === alpha.environmentId,
        betaQuoteRecord,
      );

      const betaResolved = yield* beta.rpc((c) =>
        c["identity.resolveQuote"]({
          request: {
            environmentId: alpha.environmentId,
            threadId: t4,
            messageId: originMsgId,
          },
        }),
      );
      yield* ensure(
        "Gate 4 beta resolves quote from alpha as valid signed by Elena",
        betaResolved.found === "original" &&
          betaResolved.signer?.person === "Elena Vance" &&
          betaResolved.text === originText &&
          betaResolved.source.environmentId === alpha.environmentId,
        betaResolved,
      );
      yield* Console.log(
        "GATE 4  PASS  agent -> linked server beta subagent received whole signed quote naming first original on alpha",
      );

      const originSigBlock = yield* alpha.rpc((c) =>
        c["identity.getSignedBlock"]({ threadId: t4, messageId: originMsgId, format: "sig" }),
      );
      const row1Intact = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: { carried: originSigBlock.block } }),
      );
      const tamperedOriginalBlock = originSigBlock.block.replace("canary at 5%", "canary at 99%");
      const row1Altered = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: { carried: tamperedOriginalBlock } }),
      );
      yield* ensure(
        "Gate 5 row 1 intact original",
        row1Intact.found === "original" &&
          row1Intact.carriedText === undefined &&
          row1Intact.signer?.person === "Elena Vance",
        row1Intact,
      );
      yield* ensure(
        "Gate 5 row 1 altered original preserves verified text and flags carriedText",
        row1Altered.found === "original" &&
          row1Altered.text === originText &&
          row1Altered.carriedText?.includes("canary at 99%") === true,
        row1Altered,
      );

      const offlineStmt: SignedStatement = {
        version: 1,
        signers: [elenaSigner],
        to: {
          environmentId: EnvironmentId.make("environment:unreachable-peer"),
          threadId: ThreadId.make("thread:unreachable-1"),
        },
        id: MessageId.make("msg:unreachable-1"),
        date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
        kind: "message",
        files: [],
      };
      const offlineText = "Ship hotfix 1.2.3 via TalkTo.";
      const offlineSub = yield* signWithKeys(signingKeys, offlineStmt, offlineText);
      const offlineCarriedBlock = signedBlock.render(
        { statement: offlineStmt, text: offlineText, armored: offlineSub.armored },
        "sig",
      );
      const row2Carried = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: { carried: offlineCarriedBlock } }),
      );
      yield* ensure(
        "Gate 5 row 2 carried verified without reachable original",
        row2Carried.found === "carried" &&
          row2Carried.signature.verdict.is === "valid" &&
          row2Carried.signer?.person === "Elena Vance" &&
          row2Carried.text === offlineText,
        row2Carried,
      );

      const forgedOfflineBlock = offlineCarriedBlock.replace("hotfix 1.2.3", "hotfix 9.9.9");
      const row3NotFound = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: { carried: forgedOfflineBlock } }),
      );
      yield* ensure(
        "Gate 5 row 3 forged unreachable block is not_found",
        row3NotFound.found === "not_found",
        row3NotFound,
      );
      yield* Console.log(
        "GATE 5  PASS  indirect <sig> re-entry returned original (+ altered carriedText), carried, and not_found",
      );

      const holderThread = ThreadId.make("thread:gate-10-holder-settled");
      const activeHolderThread = ThreadId.make("thread:gate-10-holder-active");
      yield* createThread(alpha, holderThread, "Gate 10 settled holder");
      yield* createThread(alpha, activeHolderThread, "Gate 10 active holder");
      const sendHolderAs = `holder-${yield* Effect.flatMap(SecureRandom.SecureRandom, (r) => r.uuidV4())}`;
      const sendActiveHolderAs = `active-holder-${yield* Effect.flatMap(SecureRandom.SecureRandom, (r) => r.uuidV4())}`;
      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-10-quote-to-holder"),
          messageId: MessageId.make("msg:gate-10-quote-trigger"),
          threadId: t4,
          createdBy: "user",
          creationSource: "web",
          text: `gate: ${encodeJson([
            {
              tool: "t3_thread_send",
              arguments: {
                threadId: holderThread,
                message: "Tracking Elena's rollout order (settled).",
                quotes: [{ messageId: originMsgId }],
              },
              as: sendHolderAs,
            },
            {
              tool: "t3_thread_send",
              arguments: {
                threadId: activeHolderThread,
                message: "Tracking Elena's rollout order (active).",
                quotes: [{ messageId: originMsgId }],
              },
              as: sendActiveHolderAs,
            },
          ])}`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        }),
      );
      yield* until(
        "t3_thread_send populated both holder threads",
        alpha.answers.pipe(
          Effect.map((all) =>
            all.some((each) => each.as === sendHolderAs) &&
            all.some((each) => each.as === sendActiveHolderAs)
              ? true
              : null,
          ),
        ),
        Duration.seconds(30),
      );
      yield* waitIdle(alpha, holderThread);
      yield* waitIdle(alpha, activeHolderThread);

      yield* alpha.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "thread.settle",
          commandId: CommandId.make("cmd:gate-10-settle"),
          threadId: holderThread,
        }),
      );
      const holderBeforeNotify = yield* alpha.rpc((c) =>
        c["orchestration.getThreadProjection"]({
          threadId: holderThread,
          fields: ["messages", "runs", "turnItems"],
        }),
      );
      const activeBeforeNotify = yield* alpha.rpc((c) =>
        c["orchestration.getThreadProjection"]({
          threadId: activeHolderThread,
          fields: ["messages", "turnItems"],
        }),
      );
      yield* ensure(
        "Gate 10 holder thread settled before withdraw",
        holderBeforeNotify.thread.settledAt !== null,
        holderBeforeNotify.thread.settledAt,
      );
      const settledCountBeforeNotify = holderBeforeNotify.messages.length;
      const settledRunsBeforeNotify = holderBeforeNotify.runs.length;
      const activeIdsBeforeNotify = new Set(activeBeforeNotify.messages.map((m) => m.id));
      const activeTurnItemIdsBeforeNotify = new Set(activeBeforeNotify.turnItems.map((i) => i.id));

      const originRef = {
        environmentId: alpha.environmentId,
        threadId: t4,
        messageId: originMsgId,
      };
      const retractReason = "Hold the rollout until Monday.";
      const retractId = MessageId.make("msg:gate-10-retract");
      const retractStmt: SignedStatement = {
        version: 1,
        signers: [elenaSigner],
        to: toA4,
        id: retractId,
        date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
        kind: "retract",
        overrides: originRef,
        files: [],
      };
      const retractSub = yield* signWithKeys(signingKeys, retractStmt, retractReason);
      yield* alpha.rpc((c) =>
        c["identity.recordOverride"]({
          statement: retractSub.statement,
          armored: retractSub.armored,
          text: retractReason,
        }),
      );

      const resolvedAlphaAfterWithdraw = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: originRef }),
      );
      const resolvedCarriedAfterWithdraw = yield* alpha.rpc((c) =>
        c["identity.resolveQuote"]({ request: { carried: originSigBlock.block } }),
      );
      yield* ensure(
        "Gate 10 withdraw shown on old and fresh quotes on alpha",
        resolvedAlphaAfterWithdraw.found === "original" &&
          resolvedAlphaAfterWithdraw.overridden?.how === "withdrawn" &&
          resolvedAlphaAfterWithdraw.overridden?.reason === retractReason &&
          resolvedCarriedAfterWithdraw.found === "original" &&
          resolvedCarriedAfterWithdraw.overridden?.how === "withdrawn",
        { resolvedAlphaAfterWithdraw, resolvedCarriedAfterWithdraw },
      );

      const betaOverride = yield* until(
        "beta receives override via PeerIdentitySync",
        beta
          .rpc((c) => c["identity.resolveQuote"]({ request: originRef }))
          .pipe(
            Effect.map((q) =>
              q.found === "original" && q.overridden?.how === "withdrawn" ? q : null,
            ),
            Effect.orElseSucceed(() => null),
          ),
        Duration.seconds(20),
      );
      yield* ensure(
        "Gate 10 linked server beta shows withdrawn override",
        betaOverride.overridden?.reason === retractReason,
        betaOverride.overridden,
      );

      const notify1 = yield* alpha.rpc((c) =>
        c["identity.notifyOverride"]({
          ref: originRef,
          threadIds: [holderThread, activeHolderThread],
        }),
      );
      const notify2 = yield* alpha.rpc((c) =>
        c["identity.notifyOverride"]({
          ref: originRef,
          threadIds: [holderThread, activeHolderThread],
        }),
      );
      yield* ensure(
        "Gate 10 notify pressed twice notifies each holder once",
        notify1.notified.includes(holderThread) &&
          notify1.notified.includes(activeHolderThread) &&
          notify2.notified.length === 0 &&
          notify2.alreadyNotified.includes(holderThread) &&
          notify2.alreadyNotified.includes(activeHolderThread),
        { notify1, notify2 },
      );

      yield* until(
        "active holder receives override notice",
        alpha
          .rpc((c) =>
            c["orchestration.getThreadProjection"]({
              threadId: activeHolderThread,
              fields: ["messages", "turnItems"],
            }),
          )
          .pipe(
            Effect.map((proj) =>
              proj.turnItems.some(
                (item) =>
                  !activeTurnItemIdsBeforeNotify.has(item.id) &&
                  item.type === "notification" &&
                  (item.resumeMessageId?.startsWith("message:override-notify:") ||
                    item.source.kind === "system"),
              )
                ? proj
                : null,
            ),
            Effect.orElseSucceed(() => null),
          ),
        Duration.seconds(20),
      );
      yield* waitIdle(alpha, activeHolderThread);
      const [activeAfterIdle, holderAfterNotify] = yield* Effect.all([
        alpha.rpc((c) =>
          c["orchestration.getThreadProjection"]({
            threadId: activeHolderThread,
            fields: ["messages", "turnItems"],
          }),
        ),
        alpha.rpc((c) =>
          c["orchestration.getThreadProjection"]({
            threadId: holderThread,
            fields: ["messages", "runs", "turnItems"],
          }),
        ),
      ]);
      const newActiveNotices = activeAfterIdle.turnItems.filter(
        (item) =>
          !activeTurnItemIdsBeforeNotify.has(item.id) &&
          item.type === "notification" &&
          (item.resumeMessageId?.startsWith("message:override-notify:") ||
            item.source.kind === "system"),
      );
      const settledOverrideNotices = holderAfterNotify.turnItems.filter(
        (item) =>
          item.type === "notification" &&
          (item.resumeMessageId?.startsWith("message:override-notify:") ||
            item.source.kind === "system"),
      );
      const notice = newActiveNotices[0];
      const noticeText =
        notice && notice.type === "notification" ? `${notice.summary}\n${notice.detail ?? ""}` : "";
      yield* ensure(
        "Gate 10 active holder got exactly one withdrawal notice after idle; settled holder stayed settled without waking",
        newActiveNotices.length === 1 &&
          (noticeText.includes(retractReason) || noticeText.includes("withdrawn")) &&
          activeAfterIdle.messages.length > activeIdsBeforeNotify.size &&
          holderAfterNotify.messages.length === settledCountBeforeNotify &&
          holderAfterNotify.runs.length === settledRunsBeforeNotify &&
          settledOverrideNotices.length === 0 &&
          holderAfterNotify.thread.settledAt !== null,
        {
          activeBeforeCount: activeIdsBeforeNotify.size,
          activeAfterCount: activeAfterIdle.messages.length,
          newActiveNoticeIds: newActiveNotices.map((item) => item.id),
          newActiveNoticeText: noticeText,
          settledBefore: settledCountBeforeNotify,
          settledAfter: holderAfterNotify.messages.length,
          settledRunsBefore: settledRunsBeforeNotify,
          settledRunsAfter: holderAfterNotify.runs.length,
          settledOverrideNoticeIds: settledOverrideNotices.map((item) => item.id),
          settledAt: holderAfterNotify.thread.settledAt,
        },
      );
      yield* Console.log(
        "GATE 10 PASS  withdraw reached old/new quotes and linked beta; Notify x2 sent 1 notice to active holder and kept settled holder parked & settled",
      );

      yield* beta.stop;

      const beforeReplaceState = yield* signingKeys.getKeysState;
      yield* ensure(
        "Gate 14 starts with Elena's single signing key",
        beforeReplaceState.keys.length === 1 &&
          beforeReplaceState.keys[0]?.fingerprint === elenaKey.fingerprint,
        beforeReplaceState,
      );

      const afterReplaceState = yield* signingKeys.replaceKey(elenaKey.fingerprint);
      const newElenaKey = afterReplaceState.keys[0];
      yield* ensure(
        "Gate 14 SigningKeys.replaceKey leaves one active replacement key",
        afterReplaceState.keys.length === 1 &&
          newElenaKey !== undefined &&
          newElenaKey.fingerprint !== elenaKey.fingerprint &&
          afterReplaceState.defaultFingerprint === newElenaKey.fingerprint,
        afterReplaceState,
      );

      const localRosterAfterReplace = yield* signingKeys.getLocalRoster;
      const signedEntries = localRosterAfterReplace.log.filter(
        (entry): entry is SignedRosterEntry => entry.pinned !== true,
      );
      yield* alpha.rpc((c) => c["identity.syncRoster"]({ entries: signedEntries }));

      const alphaRosterAfterReplace = yield* alpha.rpc((c) => c["identity.getRoster"]({}));
      const alphaHasNew = alphaRosterAfterReplace.keys.some(
        (k) => k.fingerprint === newElenaKey!.fingerprint && k.removedAt === undefined,
      );
      const alphaRemovedOld = alphaRosterAfterReplace.keys.some(
        (k) => k.fingerprint === elenaKey.fingerprint && k.removedAt !== undefined,
      );
      yield* ensure(
        "Gate 14 alpha updated with new key active and old key removed",
        alphaHasNew && alphaRemovedOld,
        alphaRosterAfterReplace.keys,
      );

      yield* beta.start;

      const betaRosterSynced = yield* until(
        "beta auto-syncs replacement from alpha on reconnect",
        beta
          .rpc((c) => c["identity.getRoster"]({}))
          .pipe(
            Effect.map((r) => {
              const hasNew = r.keys.some(
                (k) => k.fingerprint === newElenaKey!.fingerprint && k.removedAt === undefined,
              );
              const removedOld = r.keys.some(
                (k) => k.fingerprint === elenaKey.fingerprint && k.removedAt !== undefined,
              );
              return hasNew && removedOld ? r : null;
            }),
            Effect.orElseSucceed(() => null),
          ),
        Duration.seconds(30),
      );
      yield* ensure(
        "Gate 14 beta synced replacement without manual pin",
        betaRosterSynced.hasRecoveryBreak === false,
        betaRosterSynced,
      );

      const t14Beta = ThreadId.make("thread:gate-14-beta");
      yield* createThread(beta, t14Beta, "Gate 14 post-replacement");
      const postReplaceId = MessageId.make("msg:gate-14-new-key");
      const postReplaceText = "Signed with Elena's replacement key on beta.";
      const postReplaceSub = yield* signWithKeys(
        signingKeys,
        {
          version: 1,
          signers: [elenaSigner],
          to: { environmentId: beta.environmentId, threadId: t14Beta },
          id: postReplaceId,
          date: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          kind: "message",
          files: [],
        },
        postReplaceText,
      );
      yield* beta.rpc((c) =>
        c["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:gate-14-new-key"),
          messageId: postReplaceId,
          threadId: t14Beta,
          createdBy: "user",
          creationSource: "web",
          text: postReplaceText,
          attachments: [],
          dispatchMode: { type: "defer_start" },
          signature: postReplaceSub,
        }),
      );
      const proj14Beta = yield* beta.rpc((c) =>
        c["orchestration.getThreadProjection"]({ threadId: t14Beta, fields: ["messages"] }),
      );
      const postReplaceStored = proj14Beta.messages.find((m) => m.id === postReplaceId);
      yield* ensure(
        "Gate 14 message signed by replacement key valid on beta",
        postReplaceStored?.signature?.verdict.is === "valid" &&
          postReplaceStored.signature.fingerprint === newElenaKey!.fingerprint,
        postReplaceStored?.signature,
      );
      yield* Console.log(
        "GATE 14 PASS  replaced only key while beta offline; beta auto-synced add+remove on reconnect and verified new key",
      );
    }),
  );
});

const signedMessagesGate = Command.make("signed-messages-gate", {
  directory: Flag.String("directory").pipe(
    Flag.withDescription("Directory for throwaway homes (avoid tmpfs)."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Runs Gates 1, 2, 4, 5, 10, and 14 against two real built servers, real SigningKeys, and system gpg.",
  ),
  Command.withHandler((flags) => Effect.scoped(runGate(flags))),
);

Command.run(signedMessagesGate, { version: "0.0.0" }).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeHttpClient.layerUndici,
      NodeSocket.layerWebSocketConstructor,
      NodeCrypto.layer,
    ),
  ),
  NodeRuntime.runMain,
);
