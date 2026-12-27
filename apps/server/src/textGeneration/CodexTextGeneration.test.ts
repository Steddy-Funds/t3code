import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";

import { CodexSettings, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import type * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const reviewGuideInput = {
  cwd: process.cwd(),
  projectCwd: process.cwd(),
  number: 12,
  title: "Review a change",
  description: "",
  baseBranch: "main",
  baseCommit: "base",
  settledReview: "",
  readChange: Effect.succeed("+1\t$home = 1"),
  modelSelection: DEFAULT_TEST_MODEL_SELECTION,
};

const reviewGuideStop = {
  title: "Home",
  attention: null,
  excerpts: [],
  files: [],
  notes: [],
  questions: [],
};

interface FakeCodexInput {
  output: string;
  lifecyclePort?: number;
  requireArg?: string;
  forbidArg?: string;
  mcpServers?: ReadonlyArray<{ name: string; enabled: boolean }> | number;
  requiredCwd?: string;
  forbiddenCwd?: string;
  requirePrompt?: string;
  requireInstructions?: string;
  requireCanonicalOutputPath?: boolean;
  requireDaybreakOff?: boolean;
  cliProbeVersion?: string | null | undefined;
  refusal?: string;
  requireGatewayKey?: string;
}

function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireArg: input.requireArg ?? null,
    forbidArg: input.forbidArg ?? null,
    mcpServers: input.mcpServers ?? [],
    requiredCwd: input.requiredCwd ?? null,
    forbiddenCwd: input.forbiddenCwd ?? null,
    requirePrompt: input.requirePrompt ?? null,
    requireInstructions: input.requireInstructions ?? null,
    requireCanonicalOutputPath: input.requireCanonicalOutputPath ?? false,
    requireDaybreakOff: input.requireDaybreakOff ?? false,
    cliProbeVersion: input.cliProbeVersion === undefined ? "0.174.0" : input.cliProbeVersion,
    output: input.output,
    refusal: input.refusal ?? null,
    requireGatewayKey: input.requireGatewayKey ?? null,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        'if (args.includes("--version")) {',
        '  console.log(check.cliProbeVersion === null ? "unknown" : `codex-cli ${check.cliProbeVersion}`);',
        "  process.exit(0);",
        "}",
        'const isMcpList = args.includes("mcp") && args.includes("list");',
        ...(input.lifecyclePort === undefined
          ? []
          : [
              "if (!isMcpList) {",
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecyclePort),
              "await new Promise(() => {});",
              "}",
            ]),
        "if (isMcpList) {",
        '  if (typeof check.mcpServers === "number") process.exit(check.mcpServers);',
        "  process.stdout.write(JSON.stringify(check.mcpServers));",
        "  process.exit(0);",
        "}",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let daybreak = true;",
        'let instructions = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("daybreak=")) daybreak = JSON.parse(value.slice("daybreak=".length));',
        '    if (value.startsWith("developer_instructions=")) instructions = JSON.parse(value.slice("developer_instructions=".length));',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        'let prompt = "";',
        "for await (const chunk of process.stdin) prompt += chunk;",
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "// Like Codex: a later mcp_servers={...} override replaces servers earlier -c flags defined.",
        "const servers = new Map();",
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] !== "-c" && args[index] !== "--config") continue;',
        '  const value = args[index + 1] ?? "";',
        '  if (value.startsWith("mcp_servers={")) {',
        '    const named = [...value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)].map((match) => match[1]);',
        "    for (const name of [...servers.keys()]) {",
        "      if (named.includes(name)) servers.set(name, false);",
        "      else servers.delete(name);",
        "    }",
        '  } else if (value.startsWith("mcp_servers.")) {',
        '    const [name, key] = value.slice("mcp_servers.".length).split(/[.=]/);',
        "    // An enabled flag alone toggles a server another layer (config.toml) defines.",
        '    if (key === "enabled" && !servers.has(name)) continue;',
        '    servers.set(name, servers.get(name) === true || key === "url" || key === "command");',
        "  }",
        "}",
        "for (const [name, hasTransport] of servers) {",
        '  if (!hasTransport) fail("Error loading config.toml: invalid transport in `mcp_servers." + name + "`", 12);',
        "}",
        'if (check.requireDaybreakOff && daybreak) fail("Daybreak is unavailable for this model", 15);',
        'if (check.requiredCwd !== null && process.cwd() !== check.requiredCwd) fail("cannot inspect checkout", 10);',
        'if (check.forbiddenCwd !== null && process.cwd() === check.forbiddenCwd) fail("runs in the checkout", 17);',
        'if (check.requirePrompt !== null && !prompt.includes(check.requirePrompt)) fail("missing in prompt: " + check.requirePrompt, 18);',
        "if (check.requireCanonicalOutputPath && outputPath !== null && NodeFS.realpathSync(outputPath) !== outputPath) {",
        '  fail("output path is not canonical: " + outputPath, 16);',
        "}",
        'if (check.requireInstructions !== null && !instructions.includes(check.requireInstructions)) fail("missing writer task", 11);',
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if ((process.env.T3CODE_GATEWAY_KEY ?? null) !== check.requireGatewayKey) fail("another gateway key", 19);',
        'if (check.refusal !== null) fail("user\\n" + prompt + "\\n" + check.refusal, 1);',
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "",
      ].join("\n"),
    });
  });
}

function setTempDirectory(directory: string): () => void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  };
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    codexConfigToml?: string;
    models?: ReadonlyArray<string>;
    defaultModel?: string;
    cliVersion?: string | null;
    environment?: NodeJS.ProcessEnv;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    if (input.codexConfigToml !== undefined)
      yield* fs.writeFileString(`${tempDir}/config.toml`, input.codexConfigToml);
    const config = decodeCodexSettings({
      binaryPath: codexPath,
      launchArgs: input.launchArgs,
      ...(input.codexConfigToml === undefined ? {} : { homePath: tempDir }),
    });
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment,
      Effect.succeed({
        version: input.cliVersion ?? null,
        models: (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          ...(slug === input.defaultModel ? { isDefault: true } : {}),
          capabilities: null,
        })),
      }),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect("kills a stalled exec CLI when its request is interrupted", () =>
    Effect.gen(function* () {
      const probe = yield* makeProcessProbe;
      yield* withFakeCodexEnv({ output: "", lifecyclePort: probe.port }, (textGeneration) =>
        Effect.gen(function* () {
          const fiber = yield* textGeneration
            .generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.forkScoped);
          yield* probe.started;

          const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
          yield* probe.exited;
          yield* Fiber.join(interrupted);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }),
      );
    }),
  );

  it.effect.each([
    {
      selectedModel: "gpt-6-luna",
      models: ["gpt-5.6-luna", "gpt-6-astra"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-6-astra",
    },
    { selectedModel: "gpt-6-luna", models: [], expected: "gpt-6-luna" },
  ])(
    "dispatches $expected for $selectedModel from $models",
    ({ selectedModel, models, defaultModel, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Live title" }),
          models,
          ...(defaultModel ? { defaultModel } : {}),
          requireArg: `--model ${expected}`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Live title");
          }),
      ),
  );

  it.effect.each([true, false])(
    "dispatches a mail verdict only when the login lists Luna (%s)",
    (listed) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ transcription: "answer" }),
          models: [listed ? "gpt-6-luna" : "gpt-5.6-luna", "gpt-6-astra"],
          defaultModel: "gpt-6-astra",
          requireArg: "--model gpt-6-luna",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const request = textGeneration.generateTranscriptionPostProcessing({
              cwd: process.cwd(),
              prompt: "Classify the reply.",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna"),
              requiredDriver: ProviderDriverKind.make("codex"),
            });
            if (listed) {
              expect(yield* request).toEqual({ transcription: "answer" });
            } else {
              expect((yield* Effect.flip(request)).detail).toBe(
                "This Codex login does not list gpt-6-luna.",
              );
            }
          }),
      ),
  );

  it.effect("asks the very model whose availability is checked, listed or not", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hello" }),
        models: ["gpt-5.6-luna", "gpt-6-astra"],
        defaultModel: "gpt-6-astra",
        requireArg: "--model gpt-6-luna",
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Hello",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna"),
          isAvailabilityCheck: true,
        }),
    ),
  );

  it.effect.each([
    {
      name: "a refused request says when the limit ends, read in the zone Codex prints",
      refusal: "ERROR: You’ve hit your usage limit. Try again at Nov 11th, 2033 3:37 PM.",
      endsAt: "2033-11-11T09:38:00.000Z",
    },
    {
      name: "a request that fails without Codex's own error names no end",
      refusal: "The application panicked (crashed).",
      endsAt: undefined,
    },
  ])("$name", ({ refusal, endsAt }) =>
    withFakeCodexEnv(
      { output: "", refusal, environment: { ...process.env, TZ: "Asia/Dhaka" } },
      (textGeneration) =>
        textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Try again at Nov 1st, 2033 9:00 AM.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          })
          .pipe(
            Effect.flip,
            Effect.map(({ resetAt }) => expect(resetAt).toBe(endsAt)),
          ),
    ),
  );

  const gatewayRetriesOff =
    "--config model_providers.gateway.request_max_retries=0 --config model_providers.gateway.stream_max_retries=0";
  const gatewayTable =
    '[model_providers.gateway]\nname = "Gateway"\nbase_url = "https://gateway.example/v1"\n';
  it.effect.each([
    {
      name: "a check at a provider of the user's own takes the first answer",
      isAvailabilityCheck: true,
      codexConfigToml: `model_provider = "gateway"\n${gatewayTable}`,
      requireArg: gatewayRetriesOff,
    },
    {
      name: "a check follows the provider the launch arguments pick",
      isAvailabilityCheck: true,
      codexConfigToml: gatewayTable,
      launchArgs: "--config model_provider=gateway",
      requireArg: gatewayRetriesOff,
    },
    {
      name: "a check leaves the built-in provider alone, which Codex lets no setting change",
      isAvailabilityCheck: true,
      codexConfigToml: 'openai_base_url = "https://gateway.example/v1"\n',
      forbidArg: "--config model_providers.openai.request_max_retries=0",
    },
    {
      name: "a check on another gateway key has Codex take it from the environment",
      isAvailabilityCheck: true,
      gatewayKey: Redacted.make("thread-key"),
      codexConfigToml: `model_provider = "gateway"\n${gatewayTable}`,
      requireArg: `${gatewayRetriesOff} --config model_providers.gateway.env_key="T3CODE_GATEWAY_KEY"`,
      requireGatewayKey: "thread-key",
    },
    {
      name: "a title retries as Codex does",
      isAvailabilityCheck: false,
      codexConfigToml: `model_provider = "gateway"\n${gatewayTable}`,
      forbidArg: gatewayRetriesOff,
    },
  ])("$name", ({ name: _, isAvailabilityCheck, gatewayKey, ...input }) =>
    withFakeCodexEnv({ output: JSON.stringify({ title: "Hello" }), ...input }, (textGeneration) =>
      textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "Hello",
        modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        isAvailabilityCheck,
        gatewayKey,
      }),
    ),
  );

  it.effect("a check on another gateway key never falls back to Codex's own", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hello" }),
        codexConfigToml: 'model_provider = "gate.way"\n',
      },
      (textGeneration) =>
        textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Hello",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            isAvailabilityCheck: true,
            gatewayKey: Redacted.make("thread-key"),
          })
          .pipe(
            Effect.flip,
            Effect.map(({ detail }) =>
              expect(detail).toContain("couldn't read the model provider"),
            ),
          ),
    ),
  );

  it.effect("preserves custom PR instructions while allowing checkout inspection", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes", body: "Removes default shapes." }),
        launchArgs: "--config 'developer_instructions=\"Use TEAM: as the PR title prefix\"'",
        requiredCwd: process.cwd(),
        requireInstructions: "Use TEAM: as the PR title prefix",
        forbidArg: "--config features.shell_tool=false",
        mcpServers: [
          { name: "augmenter", enabled: true },
          { name: "my.server", enabled: true },
          { name: "already-off", enabled: false },
        ],
        requireArg:
          'exec --config mcp_servers={"augmenter"={enabled=false},"my.server"={enabled=false}} --config developer_instructions="Use',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "remove-default-shapes",
            commitSummary: "Remove default shapes",
            diffSummary: "shapes.ts | 2 --",
            diffPatch: "-addDefaultShapes();",
            threadContext: "user: in a few minutes PR will be up then $babysit-pr",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: "0.166.0", expected: true },
    { cliVersion: "0.149.0", expected: false },
  ])(
    "marks text generation threads as not user threads ($cliVersion)",
    ({ cliVersion, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Remove default shapes" }),
          cliVersion,
          ...(expected
            ? { requireArg: "--thread-source thread_title" }
            : { forbidArg: "--thread-source" }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Remove default shapes");
          }),
      ),
  );

  it.effect("does not generate when Codex cannot list its MCP servers", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: "remove-default-shapes" }),
        mcpServers: 2,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("could not list its MCP servers");
        }),
    ),
  );

  it.effect("keeps hooks and tools off for a title over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hookless title" }),
        launchArgs:
          "--config features.hooks=true --enable hooks --enable shell_tool --enable view_image",
        requireArg:
          "--config features.codex_hooks=false --config features.hooks=false --config features.shell_tool=false --config features.view_image=false --config features.multi_agent=false",
        forbidArg: "--enable",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Hookless title");
        }),
    ),
  );

  it.effect("gives a review guide the change in its prompt, and no tools or checkout", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ stops: [{ ...reviewGuideStop, summary: "Sets $\u2060home." }] }),
        requireArg:
          '--config features.shell_tool=false --config features.view_image=false --config features.multi_agent=false --config web_search="disabled"',
        forbiddenCwd: process.cwd(),
        requirePrompt: "<change>\n+1\t$\u2060home = 1\n</change>",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateReviewGuide(reviewGuideInput);
          expect(result.stops[0]?.summary).toBe("Sets $home.");
        }),
    ),
  );

  it.effect.each(["0.146.0", null])(
    "writes no review guide with a Codex whose tools can't all be turned off (%s)",
    (cliProbeVersion) =>
      withFakeCodexEnv(
        { output: JSON.stringify({ stops: [] }), cliProbeVersion },
        (textGeneration) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(textGeneration.generateReviewGuide(reviewGuideInput));
            expect(error.detail).toContain("choose Claude as the review guide model");
          }),
      ),
  );

  it.effect.each([
    { cliVersion: null, strict: false, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: "0.160.0", strict: true, expected: false },
    { cliVersion: "0.161.0", cliProbeVersion: "0.161.0", strict: true, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: null, strict: true, expected: false },
  ])("turns off inherited Daybreak when the CLI accepts it ($cliVersion, strict=$strict)", (row) =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Background title" }),
        cliVersion: row.cliVersion,
        cliProbeVersion: row.cliProbeVersion,
        launchArgs: `${row.strict ? "--strict-config " : ""}${row.expected ? "--config daybreak=true" : ""}`,
        requireDaybreakOff: row.expected,
        ...(row.expected ? {} : { forbidArg: "--config daybreak=false" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Background title");
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --oss --local-provider ollama --listen off",
        requireArg: "--strict-config --oss --local-provider ollama",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers can outlive request scopes; temp files scoped there would be reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("passes Codex a canonical output path when the temp directory is a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realTemp = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-real-" });
      const linkParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-link-" });
      const linkedTemp = path.join(linkParent, "tmp");
      yield* fs.symlink(realTemp, linkedTemp);
      const restoreTempDirectory = setTempDirectory(linkedTemp);
      yield* Effect.addFinalizer(() => Effect.sync(restoreTempDirectory));
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Canonical title" }),
          requireCanonicalOutputPath: true,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Canonical title");
          }),
      );
    }),
  );
});
