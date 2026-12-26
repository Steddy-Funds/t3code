import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL, ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { type AcpError, AcpRequestError } from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";
import { expect } from "vite-plus/test";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { type LookAnswer, lookAnswer } from "../orchestration-v2/ModelOutages.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";

import {
  type AntigravityTextGenerationOptions,
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "./AntigravityTextGeneration.ts";

type TextRuntime = Effect.Success<ReturnType<AntigravityTextGenerationOptions["makeRuntime"]>>;

const requestContext = { requestId: "test-request", method: "test" };
const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const modelSelection = {
  instanceId: ProviderInstanceId.make("antigravity-test"),
  model: "gemini-test",
};
const encodeMetadata = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

const ERROR_STEP = 17;
const sessionLog = (file: string, use: (log: NodeSqlite.DatabaseSync) => unknown) => {
  const log = new NodeSqlite.DatabaseSync(file);
  try {
    use(log);
  } finally {
    log.close();
  }
};

interface PromptContext {
  readonly emit: (
    update: AcpSchema.SessionNotification["update"],
    sessionId?: string,
  ) => Effect.Effect<void, AcpError>;
  permission: Parameters<TextRuntime["handleRequestPermission"]>[0];
  readFile: Parameters<TextRuntime["handleReadTextFile"]>[0];
  createTerminal: Parameters<TextRuntime["handleCreateTerminal"]>[0];
  readonly cwd: string;
}

const makeFixture = Effect.fn("makeAntigravityTextGenerationFixture")(function* (
  options: {
    readonly outputs?: ReadonlyArray<string>;
    readonly prompt?: (context: PromptContext) => Effect.Effect<AcpSchema.PromptResponse, AcpError>;
    readonly sessionId?: string;
    readonly startupSkills?: boolean;
    readonly initialModel?: string;
    readonly rejectThinkingUpdate?: boolean;
    readonly gateway?: boolean;
    readonly refusal?: string;
    readonly keepsRetrying?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-test-" });
  const profileDirectory = path.join(root, "profile");
  const projectDirectory = path.join(root, "project");
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  const nativeSessionId = options.sessionId ?? SESSION_ID;
  const sessionBase = path.join(conversations, SESSION_ID);
  const brainDirectory = path.join(profileDirectory, "antigravity-acp", "brain", SESSION_ID);
  yield* fs.makeDirectory(projectDirectory, { recursive: true });
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.writeFileString(path.join(projectDirectory, "keep.txt"), "untouched");
  yield* fs.writeFileString(path.join(conversations, "user-session.db"), "keep native history");
  const enteredPrompt = yield* Deferred.make<void>();
  const promptsEntered = yield* Queue.unbounded<void>();
  const state = {
    workspaces: [] as Array<string>,
    closed: [] as Array<string>,
    prompts: [] as Array<Parameters<TextRuntime["prompt"]>[0]>,
    selectedModels: [] as Array<string>,
    selectedModes: [] as Array<string>,
    promptThinkingLevels: [] as Array<string>,
    thinkingUpdates: [] as Array<string>,
    nativeFilesAtClose: [] as Array<boolean>,
    cancellations: 0,
  };
  const outputs = [...(options.outputs ?? ['{"title":"Repair login"}'])];
  const incoming: Omit<PromptContext, "cwd" | "emit"> = {
    permission: () => Effect.die("No permission handler."),
    readFile: () => Effect.die("No file handler."),
    createTerminal: () => Effect.die("No terminal handler."),
  };

  const withProcess: AntigravityTextGenerationOptions["withProcess"] = (_stop, task) => task;

  const makeRuntime: AntigravityTextGenerationOptions["makeRuntime"] = (cwd) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
      state.workspaces.push(cwd);
      expect(yield* fs.readDirectory(cwd).pipe(Effect.orDie)).toEqual([]);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          state.nativeFilesAtClose.push(yield* fs.exists(`${sessionBase}.db`).pipe(Effect.orDie));
          state.closed.push(cwd);
        }),
      );
      let sessionUpdate: Parameters<TextRuntime["handleSessionUpdate"]>[0] = () => Effect.void;
      let currentModel = options.initialModel ?? modelSelection.model;
      let thinkingLevel = "high";

      return {
        start: () =>
          Effect.gen(function* () {
            if (options.startupSkills) {
              for (const directory of [".agents", ".gemini"]) {
                yield* fs.makeDirectory(path.join(cwd, directory, "skills"), { recursive: true });
              }
            }
            yield* fs.makeDirectory(brainDirectory, { recursive: true });
            if (options.refusal === undefined)
              yield* fs.writeFileString(`${sessionBase}.db`, "helper session");
            else
              sessionLog(`${sessionBase}.db`, (log) =>
                log.exec(
                  "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
                ),
              );
            yield* fs.writeFileString(`${sessionBase}.db-wal`, "helper journal");
            const metadata = yield* encodeMetadata({ cwd });
            yield* fs.writeFileString(`${sessionBase}.meta`, metadata);
            yield* fs.writeFileString(path.join(brainDirectory, "output.txt"), "helper artifact");
            return {
              sessionId: nativeSessionId,
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: { sessionId: nativeSessionId },
              modelConfigId: "model",
            };
          }).pipe(Effect.orDie),
        setMode: (mode) =>
          Effect.sync(() => {
            state.selectedModes.push(mode);
            return {};
          }),
        getConfigOptions: Effect.sync(() => {
          const config: Array<AcpSchema.SessionConfigOption> = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: currentModel,
              options: [
                { value: modelSelection.model, name: "Gemini test" },
                { value: "gemini-native-default", name: "Gemini native default" },
              ],
            },
          ];
          if (currentModel === modelSelection.model) {
            config.push({
              id: "thinking_level",
              name: "Thinking level",
              category: "thought_level",
              type: "select",
              currentValue: thinkingLevel,
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            });
          }
          return config;
        }),
        getEvents: () => Stream.fromQueue(events),
        setModel: (model) =>
          Effect.sync(() => {
            state.selectedModels.push(model);
            currentModel = model;
          }),
        setConfigOption: (id, value) =>
          Effect.gen(function* () {
            if (id === "thinking_level" && typeof value === "string") {
              state.thinkingUpdates.push(value);
              if (options.rejectThinkingUpdate) {
                return yield* AcpRequestError.invalidParams(
                  "Thinking level is no longer available.",
                );
              }
              thinkingLevel = value;
            }
            return { configOptions: [] };
          }),
        prompt: (request) =>
          Effect.gen(function* () {
            state.prompts.push(request);
            state.promptThinkingLevels.push(thinkingLevel);
            yield* Deferred.succeed(enteredPrompt, undefined);
            yield* Queue.offer(promptsEntered, undefined);
            const emit: PromptContext["emit"] = (update, sessionId = nativeSessionId) =>
              sessionUpdate({ sessionId, update });
            if (options.prompt) {
              return yield* options.prompt({
                emit,
                ...incoming,
                cwd,
              });
            }
            const { refusal } = options;
            if (refusal !== undefined) {
              sessionLog(`${sessionBase}.db`, (log) =>
                log
                  .prepare("INSERT INTO steps VALUES (0, ?, ?)")
                  .run(ERROR_STEP, Buffer.from(refusal)),
              );
              if (options.keepsRetrying) return yield* Effect.never;
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "You have exhausted your quota on this model." },
              });
              return { stopReason: "end_turn" };
            }
            const output = outputs.shift() ?? '{"title":"Repair login"}';
            yield* emit({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Choose concise text." },
            });
            yield* emit(
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "unrelated session" },
              },
              "another-session",
            );
            for (const text of [output.slice(0, 9), output.slice(9)]) {
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              });
            }
            return { stopReason: "end_turn" };
          }),
        cancel: Effect.gen(function* () {
          state.cancellations += 1;
          const acknowledge = yield* Deferred.make<void>();
          yield* Queue.offer(events, { _tag: "EventStreamBarrier", acknowledge });
          yield* Deferred.await(acknowledge);
        }),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }),
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            incoming.permission = handler;
          }),
        handleElicitation: () => Effect.void,
        handleReadTextFile: (handler) =>
          Effect.sync(() => {
            incoming.readFile = handler;
          }),
        handleWriteTextFile: () => Effect.void,
        handleCreateTerminal: (handler) =>
          Effect.sync(() => {
            incoming.createTerminal = handler;
          }),
        handleTerminalOutput: () => Effect.void,
        handleTerminalWaitForExit: () => Effect.void,
        handleTerminalKill: () => Effect.void,
        handleTerminalRelease: () => Effect.void,
        handleUnknownExtRequest: () => Effect.void,
      } satisfies TextRuntime;
    });

  const textGeneration = yield* makeAntigravityTextGeneration({
    profileDirectory,
    makeRuntime,
    withProcess,
    ...(options.gateway && { gateway: true }),
  });
  const titleInput = { cwd: projectDirectory, message: "Repair Google login", modelSelection };
  const assertCleaned = Effect.gen(function* () {
    expect(state.closed).toEqual(state.workspaces);
    for (const workspace of state.workspaces) {
      expect(yield* fs.exists(workspace)).toBe(false);
    }
    expect(yield* fs.exists(`${sessionBase}.db`)).toBe(false);
    expect(yield* fs.exists(`${sessionBase}.db-wal`)).toBe(false);
    expect(yield* fs.exists(`${sessionBase}.meta`)).toBe(false);
    expect(yield* fs.exists(brainDirectory)).toBe(false);
    expect(yield* fs.readFileString(path.join(projectDirectory, "keep.txt"))).toBe("untouched");
    expect(yield* fs.readFileString(path.join(conversations, "user-session.db"))).toBe(
      "keep native history",
    );
  });
  return {
    fs,
    path,
    profileDirectory,
    projectDirectory,
    sessionBase,
    brainDirectory,
    state,
    incoming,
    enteredPrompt,
    nextPrompt: Queue.take(promptsEntered),
    textGeneration,
    titleInput,
    assertCleaned,
  };
});

it.layer(NodeServices.layer)("AntigravityTextGeneration", (it) => {
  const cooldown = `request failed (code 429): {"error":{"code":"model_cooldown","message":"All credentials for model gemini-4-neon are cooling down via provider antigravity","model":"gemini-4-neon","reset_seconds":7380,"reset_time":"2h3m"}}`;
  const saidByGateway = (code: number, message: string) =>
    `request failed (code ${code}): ${JSON.stringify({ error: { message } })}`;
  const inTwoHours = "1970-01-01T02:03:00.000Z";
  it.effect.each<
    [
      string,
      { gateway: boolean; refusal: string },
      Partial<Extract<LookAnswer, { type: "refused" }>>,
    ]
  >([
    [
      "logins that cool down",
      { gateway: true, refusal: cooldown },
      { kind: "usage_limit", resetsAt: Date.parse(inTwoHours), isNamed: false, namesItsEnd: true },
    ],
    [
      "a quota that Google has closed",
      {
        gateway: true,
        refusal:
          "RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2h3m.",
      },
      { kind: "usage_limit", resetsAt: Date.parse(inTwoHours), isNamed: false, namesItsEnd: true },
    ],
    [
      "the quota of a Google login of its own",
      {
        gateway: false,
        refusal:
          "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m.",
      },
      { kind: "usage_limit", resetsAt: Date.parse(inTwoHours), isNamed: false, namesItsEnd: true },
    ],
    [
      "a closed budget",
      {
        gateway: true,
        refusal: saidByGateway(
          429,
          "Gateway budget: key one has used its pace. Opens 00:30Z. (reset after 30m0s)",
        ),
      },
      { kind: "key_budget", resetsAt: 30 * 60_000, isNamed: true },
    ],
    [
      "logins that the gateway calls used up",
      {
        gateway: true,
        refusal: saidByGateway(
          503,
          "auth_unavailable: Gateway: every antigravity login has used up its limit: no auth available (providers=antigravity, model=gemini-4-neon). Opens 1970-01-01 02:03Z. (reset after 2h3m0s)",
        ),
      },
      { kind: "usage_limit", resetsAt: Date.parse(inTwoHours), isNamed: true },
    ],
    [
      "logins that need a sign-in",
      {
        gateway: true,
        refusal: saidByGateway(
          503,
          "auth_unavailable: Gateway: every antigravity login needs a new sign-in: no auth available (providers=antigravity, model=gemini-4-neon)",
        ),
      },
      { kind: "sign_in", resetsAt: undefined, isNamed: true },
    ],
    [
      "no usable login",
      {
        gateway: true,
        refusal: saidByGateway(
          503,
          "auth_unavailable: no auth available (providers=antigravity, model=gemini-4-neon)",
        ),
      },
      { kind: "no_usable_login", resetsAt: undefined, isNamed: true },
    ],
  ])("T3's look hears of %s, though Antigravity words it as a reply", ([, options, expected]) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture(options);
      const error = yield* fixture.textGeneration
        .generateThreadTitle({ ...fixture.titleInput, isAvailabilityCheck: true })
        .pipe(Effect.flip);
      expect(lookAnswer(error, 0)).toMatchObject({ type: "refused", ...expected });
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    ["a gateway that fails", "request failed (code 503): no healthy upstream"],
    [
      "a refused key",
      'request failed (code 401): {"error":{"message":"Incorrect API key provided"}}',
    ],
  ] as const)("T3's look takes %s for no outage and for no answer", ([, refusal]) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ gateway: true, refusal });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(lookAnswer(error, 0)).toEqual({ type: "silent" });
    }),
  );

  it.effect("T3's look takes the first refusal, and a title waits while Antigravity retries", () =>
    Effect.gen(function* () {
      const refusal = saidByGateway(503, "auth_unavailable: no auth available");
      const fixture = yield* makeFixture({ gateway: true, refusal, keepsRetrying: true });
      const generate = (isAvailabilityCheck: boolean) =>
        fixture.textGeneration
          .generateThreadTitle({ ...fixture.titleInput, isAvailabilityCheck })
          .pipe(Effect.flip, Effect.forkScoped);
      const endsWithin = Effect.fnUntraced(function* (
        fiber: Fiber.Fiber<unknown, unknown>,
        seconds: number,
      ) {
        for (let second = 0; second < seconds && !fiber.pollUnsafe(); second++)
          yield* TestClock.adjust("1 second");
        return fiber.pollUnsafe() !== undefined;
      });
      const checked = yield* generate(true);
      yield* fixture.nextPrompt;
      expect(yield* endsWithin(checked, 60)).toBe(true);
      expect(lookAnswer(yield* Fiber.join(checked), 0)).toMatchObject({
        type: "refused",
        kind: "no_usable_login",
      });
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;

      const titled = yield* generate(false);
      yield* fixture.nextPrompt;
      expect(yield* endsWithin(titled, 60)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("generates all helper types and cleans up", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        startupSkills: true,
        outputs: [
          '{"subject":"  Repair Google login.\\nExtra line","body":"  Keep the remote callback.  ","branch":"Repair Login"}',
          '```json\n{"title":" Repair Google login\\nExtra line","body":"  ## Summary\\nSupport remote callbacks.  "}\n```',
          '{"branch":" Repair Google Login "}',
          '{"title":"  \\"Repair Google login\\"  "}',
        ],
      });
      const common = { cwd: fixture.projectDirectory, modelSelection };
      expect(
        yield* fixture.textGeneration.generateCommitMessage({
          ...common,
          branch: "feature/login",
          stagedSummary: "M login.ts",
          stagedPatch: "+handleRemoteCallback()",
          includeBranch: true,
        }),
      ).toEqual({
        subject: "Repair Google login",
        body: "Keep the remote callback.",
        branch: "feature/repair-login",
      });
      expect(
        yield* fixture.textGeneration.generatePrContent({
          ...common,
          baseBranch: "main",
          headBranch: "feature/login",
          commitSummary: "Repair login",
          diffSummary: "M login.ts",
          diffPatch: "+handleRemoteCallback()",
        }),
      ).toEqual({ title: "Repair Google login", body: "## Summary\nSupport remote callbacks." });
      expect(
        yield* fixture.textGeneration.generateBranchName({
          ...common,
          message: "Repair Google login",
        }),
      ).toEqual({ branch: "repair-google-login" });
      expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
        title: "Repair Google login",
      });
      expect(new Set(fixture.state.workspaces).size).toBe(4);
      expect(fixture.state.workspaces).not.toContain(fixture.projectDirectory);
      expect(fixture.state.nativeFilesAtClose).toEqual([true, true, true, true]);
      expect(fixture.state.selectedModes).toEqual(["default", "default", "default", "default"]);
      expect(fixture.state.selectedModels).toEqual(Array(4).fill(modelSelection.model));
      expect(fixture.state.prompts[0]?.prompt).toEqual([
        { type: "text", text: expect.stringContaining("+handleRemoteCallback()") },
      ]);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("aborts on tool_call even without a permission request", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        prompt: ({ emit }) =>
          emit({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read files" }).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("tool work");
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("rejects native permission and choice requests instead of answering them", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const reply = yield* fixture.incoming.permission(
        {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "question-1", title: "Choose a title", kind: "other" },
          options: [
            { optionId: "first-native-choice", name: "Use this title", kind: "allow_once" },
            { optionId: "second-native-choice", name: "Use this title", kind: "allow_once" },
          ],
        },
        requestContext,
      );
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(reply).toEqual({ outcome: { outcome: "cancelled" } });
      expect(error.detail).toContain("permission or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each(["file", "terminal"] as const)("denies unexpected %s requests", (kind) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const denied = yield* kind === "file"
        ? fixture.incoming
            .readFile({ sessionId: SESSION_ID, path: "/not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit)
        : fixture.incoming
            .createTerminal({ sessionId: SESSION_ID, command: "not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit);
      expect(Exit.isFailure(denied)).toBe(true);
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(error.detail).toContain("tool or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    { name: "native default", selected: undefined, expected: "high", updates: [] },
    {
      name: "after switching models",
      selected: "low",
      expected: "low",
      updates: ["low"],
      initialModel: "gemini-native-default",
    },
    { name: "when not advertised", selected: "medium", expected: "high", updates: [] },
    {
      name: "when rejected",
      selected: "low",
      expected: "high",
      updates: ["low"],
      rejectThinkingUpdate: true,
    },
  ])(
    "generates a title with the thinking level $name",
    ({ selected, expected, updates, initialModel, rejectThinkingUpdate }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          initialModel: initialModel ?? modelSelection.model,
          rejectThinkingUpdate: rejectThinkingUpdate === true,
        });
        const result = yield* fixture.textGeneration.generateThreadTitle({
          ...fixture.titleInput,
          modelSelection: {
            ...modelSelection,
            model: initialModel === undefined ? ANTIGRAVITY_DEFAULT_MODEL : modelSelection.model,
            ...(selected === undefined
              ? {}
              : { options: [{ id: "thinking_level", value: selected }] }),
          },
        });
        expect(result).toEqual({ title: "Repair login" });
        expect(fixture.state.selectedModels).toEqual(
          initialModel === undefined ? [] : [modelSelection.model],
        );
        expect(fixture.state.thinkingUpdates).toEqual(updates);
        expect(fixture.state.promptThinkingLevels).toEqual([expected]);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect.each([
    {
      name: "hooks.json",
      value: '{"default":{"PreInvocation":[{"command":"do-not-run"}]}}',
      available: false,
    },
    {
      name: "mcp_config.json",
      value: '{"mcpServers":{"server":{"command":"do-not-run"}}}',
      available: false,
    },
    { name: "hooks.json", value: "{}", available: true },
  ])("checks $name before starting a helper, available=$available", ({ name, value, available }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
      yield* fixture.fs.makeDirectory(configDirectory, { recursive: true });
      yield* fixture.fs.writeFileString(fixture.path.join(configDirectory, name), value);
      expect(yield* isAntigravityTextGenerationAvailable(fixture.profileDirectory)).toBe(available);
      const result = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.exit);
      expect(Exit.isSuccess(result)).toBe(available);
      expect(fixture.state.workspaces.length).toBe(available ? 1 : 0);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("closes all helper resources when stopped by caller", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      yield* Fiber.interrupt(child);
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("refuses unsafe native session IDs without deleting other files", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ sessionId: "../../user-session" });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("invalid text helper session ID");
      expect(fixture.state.prompts).toEqual([]);
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe("helper session");
      expect(fixture.state.closed).toEqual(fixture.state.workspaces);
    }),
  );

  it.effect("keeps native sessions whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.db`, "keep this session");
      const metadata = yield* encodeMetadata({ cwd: fixture.projectDirectory });
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.meta`, metadata);
      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: SESSION_ID,
        cwd: "different-temporary-workspace",
      });
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe(
        "keep this session",
      );
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.meta`)).toBe(metadata);
    }),
  );
});
