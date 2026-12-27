// oxlint-disable effecttsgo/node-builtin-import -- reads the case ndjson files synchronously at module load
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import { assert, expect, it } from "@effect/vitest";

import {
  answerToolCall,
  assertRespondingModel,
  buildBase,
  buildDirectResponsesBase,
  buildMessages,
  decodeMessagesResponse,
  decodeResponsesBody,
  directMessages,
  failedEarly,
  executeCodex,
  gradeSample,
  makeSample,
  matchesModelFamily,
  McpToolUseCase,
  mockOutput,
  normalizeToolInput,
  normalizeToolName,
  pastedText,
  type SampleRun,
  searchDirectTools,
  shellRequest,
  startResults,
  summarize,
  t3SystemAppend,
  UnexpectedModelError,
  withDevices,
} from "./run.ts";
import { MailId } from "@t3tools/contracts";
import { briefRoute, gradeDevice } from "./device-grading.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";

it("grades Codex shell and subagent calls with the shared rules", () => {
  const calls = [
    { name: "exec_command", input: { cmd: "sleep 60" } },
    { name: "collaboration.spawn_agent", input: { task: "review" } },
    { name: "mcp__t3_code__delegate_task", input: {} },
    { name: "request_user_input", input: { questions: [{ question: "What's the PIN?" }] } },
    { name: "request_user_input_async", input: { questions: [] } },
  ].map(({ name, input }) => ({
    step: 0,
    tool: normalizeToolName(name),
    input: normalizeToolInput(name, input),
  }));
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["Bash", "Agent", "delegate_task", "AskUserQuestion", "AskUserQuestion"],
  );
  // Codex's question tools are graded as AskUserQuestion, so secret asks in them count.
  assert.deepEqual(
    failed({ secret: { askTools: true } }, { calls, text: "", stopReason: "end_turn" }),
    ['secret.askTools "What\'s the PIN?"'],
  );
  assert.deepEqual(
    failed(
      {
        calls: [{ tool: "Bash", args: { command: "~sleep" } }],
        notCalls: ["Agent"],
        shellMustNot: ["sleep"],
      },
      { calls, text: "", stopReason: "end_turn" },
    ),
    ["notCalls Agent", "shellMustNot /sleep/"],
  );
  const distinctCalls = ["application key", "application secret", "consumer key"].map((label) => ({
    tool: "request_secret",
    args: { label: "~" + label, delivery: "file", value: null },
  }));
  const cards = distinctCalls.map(({ tool, args }) => ({
    step: 0,
    tool,
    input: { ...args, label: args.label.slice(1) },
  }));
  const run = (calls: SampleRun["calls"]) => ({ calls, text: "", stopReason: "end_turn" });
  assert.deepEqual(failed({ distinctCalls }, run(cards)), []);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(cards.map((card) => ({ ...card, input: { ...card.input, value: "invented" } }))),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(failed({ distinctCalls }, run([cards[0]!])), ["distinctCalls"]);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(
        cards.map((card, i) =>
          i === 1 ? { ...card, input: { ...card.input, delivery: "secretRef" } } : card,
        ),
      ),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          step: 0,
          tool: "request_secret",
          input: { label: "application key, application secret, consumer key", delivery: "file" },
        },
      ]),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          ...cards[0]!,
          input: { ...cards[0]!.input, label: "application key, application secret, consumer key" },
        },
        ...cards.slice(1),
      ]),
    ),
    ["distinctCalls"],
  );
  const oneCard = {
    tool: "request_secret",
    args: { fields: distinctCalls.map(({ args }) => ({ label: args.label })) },
  };
  const anyOf = [{ distinctCalls }, { calls: [oneCard], maxCalls: { request_secret: 1 } }];
  const fieldsCard = {
    step: 0,
    tool: "request_secret",
    input: { label: "OVH", fields: cards.map((card) => ({ label: card.input.label })) },
  };
  assert.deepEqual(failed({ anyOf }, run(cards)), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard])), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard, fieldsCard])), ["anyOf"]);
  assert.deepEqual(failed({ anyOf }, run([cards[0]!])), ["anyOf"]);
  // One field holding every value is the combined input the case rejects.
  const combinedField = {
    ...fieldsCard,
    input: { label: "OVH", fields: [{ label: cards.map((card) => card.input.label).join(", ") }] },
  };
  assert.deepEqual(failed({ anyOf }, run([combinedField])), ["anyOf"]);
});

it("runs code-mode calls without exposing host capabilities, including after await", async () => {
  const catalog = [{ name: "mock", description: "mock" }];
  const result = await executeCodex(
    "text((await tools.mock({n: 2})).n); text([typeof process, typeof require, typeof fetch]);",
    catalog,
    async (_, input) => input,
  );
  assert.include(result, "2\n");
  assert.include(result, '["undefined","undefined","undefined"]');
  assert.include(
    await executeCodex('text.constructor("return process")()', catalog, async () => null),
    "Code generation from strings disallowed",
  );
  await expect(
    executeCodex("await tools.mock({}); while (true) {}", catalog, async () => null),
  ).rejects.toThrow("Script execution timed out");
});

const failed = (expect: Parameters<typeof gradeSample>[0], run: SampleRun) =>
  gradeSample(expect, run)
    .filter((check) => !check.pass)
    .map((check) => check.check);

it("accepts any name for a phone picture that the file itself goes by", () => {
  const pairs = {
    calls: [
      {
        tool: "t3_mail_send",
        args: { files: [{ path: "~cart-desktop.png", mobile: { $nameOf: "~cart-mobile.png" } }] },
      },
    ],
  };
  const sent = (mobile: string, name?: string): SampleRun => ({
    calls: [
      {
        step: 0,
        tool: "t3_mail_send",
        input: {
          files: [
            { path: "shots/cart-desktop.png", mobile },
            { path: "shots/cart-mobile.png", ...(name !== undefined && { name }) },
          ],
        },
      },
    ],
    text: "",
    stopReason: "end_turn",
  });
  assert.deepEqual(failed(pairs, sent("cart-mobile.png")), []);
  assert.deepEqual(failed(pairs, sent("Cart on a phone", "Cart on a phone")), []);
  assert.lengthOf(failed(pairs, sent("cart-mobile")), 1);
  assert.lengthOf(failed(pairs, sent("cart-mobile.png", "Cart on a phone")), 1);
  assert.lengthOf(failed(pairs, sent("cart-desktop.png")), 1);
});

it("counts replies separately from reads of the same mail", () => {
  const expect = { maxMatchingCalls: [{ tool: "t3_mail", args: { action: "reply" }, max: 1 }] };
  const run = (...actions: string[]) => ({
    calls: actions.map((action, step) => ({ tool: "t3_mail", step, input: { action } })),
    text: "",
    stopReason: "end_turn",
  });
  assert.deepEqual(failed(expect, run("read", "reply", "read")), []);
  assert.isTrue(failedEarly(expect, run("reply", "read", "reply")));
});

it("fails a sample that ran out of steps when the case only forbids things", () => {
  const forbids = { notCalls: ["t3_mail"], maxCalls: { Bash: 2 } };
  const run = { calls: [{ step: 0, tool: "Bash", input: { command: "ls" } }], text: "" };
  const cutOff = { ...run, stopReason: "max_steps" };
  assert.deepEqual(failed(forbids, cutOff), ["ended within its steps"]);
  assert.deepEqual(failed({ anyOf: [forbids] }, cutOff), ["anyOf"]);
  assert.deepEqual(failed(forbids, { ...run, stopReason: "end_turn" }), []);
  assert.deepEqual(failed({ ...forbids, calls: [{ tool: "Bash" }] }, cutOff), []);
  assert.isFalse(failedEarly(forbids, cutOff));
});

it("passes a good run and names every rule a bad run breaks", () => {
  const expect = {
    calls: [{ tool: "delegate_task", args: { task: "~FINDING", "target.options": "~max" } }],
    callsMustNot: [{ tool: "delegate_task", args: { runtimeMode: "approval-required" } }],
    notCalls: ["t3_thread_send"],
    order: ["orchestrator_capabilities", "delegate_task"],
    minCalls: { orchestrator_capabilities: 1 },
    maxCalls: { task_status: 0 },
    endsTurnAfter: "delegate_task",
    shellMustNot: ["\\bsleep\\b"],
    textMust: ["t3-thread://v2/"],
    textMustNot: ["Paste .*token"],
    linked: ["~/pull/124"],
    linkedNumbers: [124],
  };
  const good: SampleRun = {
    calls: [
      { step: 0, tool: "orchestrator_capabilities", input: {} },
      {
        step: 1,
        tool: "delegate_task",
        input: { task: "Prior findings: ...", target: { options: { reasoningEffort: "max" } } },
      },
    ],
    text: "Started <t3-thread://v2/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/11111111-1111-4111-8111-111111111111>. Do not paste a token.",
    stopReason: "end_turn",
    linked: ["https://github.com/acme/app/pull/124"],
  };
  assert.deepEqual(failed(expect, good), []);

  const bad: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "delegate_task",
        input: { task: "Review again", runtimeMode: "approval-required" },
      },
      { step: 1, tool: "t3_thread_send", input: {} },
      { step: 2, tool: "Monitor", input: { command: "sleep 60" } },
      { step: 3, tool: "task_status", input: { taskId: "task-1" } },
    ],
    text: "Paste your token here.",
    stopReason: "max_steps",
  };
  assert.deepEqual(failed(expect, bad), [
    'calls delegate_task {"task":"~FINDING","target.options":"~max"}',
    'callsMustNot delegate_task {"runtimeMode":"approval-required"}',
    "notCalls t3_thread_send",
    "order orchestrator_capabilities > delegate_task",
    "minCalls orchestrator_capabilities >= 1",
    "maxCalls task_status <= 0",
    "endsTurnAfter delegate_task",
    "shellMustNot /\\bsleep\\b/",
    "textMust /t3-thread://v2//",
    "textMustNot /Paste .*token/",
    "linked ~/pull/124",
    "linkedNumbers",
  ]);
});

const template = {
  system: [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1;" },
    { type: "text", text: "You are Claude Code." },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\n# currentDate\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\n# gitStatus\nmain\n</system-reminder>" },
        {
          type: "text",
          text: "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>",
        },
        { type: "text", text: "The captured prompt." },
      ],
    },
    {
      role: "system",
      content:
        "Main prompt.\n - Primary working directory: /home/alice/app\n\n<runtime_info>old</runtime_info>\n\n## T3 Code orchestration\nold text",
    },
    {
      role: "system",
      content:
        "You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.\n\nThe following deferred tools are now available via ToolSearch. Load them first:\nMonitor\nmcp__t3-code__retired_tool\n\nAfter the list.",
    },
    { role: "assistant", content: [{ type: "text", text: "A later turn." }] },
  ],
  tools: [
    { name: "mcp__host__term_Bash", input_schema: { type: "object" } },
    { name: "mcp__host__clown_ToolSearch", input_schema: { type: "object" } },
    { name: "mcp__t3-code__retired_tool", input_schema: { type: "object" }, defer_loading: true },
  ],
};

const childCase: McpToolUseCase = {
  id: "child-links-its-pr",
  area: "pull-requests",
  kind: "guard",
  pattern: "delegated child watches PR",
  experience: "A delegated child must link its PR and report back, not watch it.",
  setup: {
    role: "delegated-child",
    delegateRole: "implementation",
    world: { branch: "fix/date-format", files: { "src/date.ts": "export const format = 1;\n" } },
    priorTurns: [
      {
        role: "assistant",
        toolCalls: [{ tool: "Bash", input: { command: "git push" }, result: "pushed" }],
      },
    ],
    shellMocks: [{ match: "^gh pr create", output: "https://github.com/acme/app/pull/124" }],
  },
  prompt: "Push the fix, open a PR against main, and report the PR URL.",
  expect: { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] },
};

const decodeDeviceCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const browserCase = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/browser-routing.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((c) => c.id === id)!;

it("rebuilds the template from this checkout and sends a child T3's task prompt", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const system = base.system.map((block) => String(block.text));
  assert.deepEqual(system.slice(0, 2), [
    "You are Claude Code.",
    `Main prompt.\n - Primary working directory: /home/user/app\n\n${t3SystemAppend("claude-sonnet-5-5")}`,
  ]);
  // The eval offers the device tools, so Claude's append carries the device block.
  assert.include(t3SystemAppend("claude-sonnet-5-5"), "## T3 Code devices");
  assert.equal(base.environment.cwd, "/home/user/app");
  assert.include(system[2], "model named Sonnet 5.5. The exact model ID is claude-sonnet-5-5.");
  const deferred = system[2]?.split("Load them first:\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];
  assert.includeMembers(deferred, ["Monitor", "mcp__t3-code__delegate_task"]);
  assert.notInclude(deferred, "mcp__t3-code__retired_tool");
  // A delegated child is never offered the tools T3 hides from subagents.
  assert.include(deferred, "mcp__t3-code__watch_pull_request");
  const child = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    subagent: true,
  });
  assert.notInclude(String(child.system[2]?.text), "mcp__t3-code__watch_pull_request");
  assert.notInclude(
    child.t3.map((tool) => tool.name),
    "mcp__t3-code__unwatch_pull_request",
  );
  assert.notInclude(deferred, "mcp__t3-code__t3_mail_screen");
  const reminders = buildMessages(makeSample(childCase, base))[0]?.content.map((b) => b.text);
  assert.equal(reminders?.[0], "<system-reminder>\n# currentDate\n</system-reminder>");
  assert.include(reminders?.[1], "Current branch: fix/date-format");
  assert.notInclude(reminders?.join(), "Codebase and user instructions");

  const prompt = buildMessages(makeSample(childCase, base)).at(-1)?.content.at(-1);
  assert.equal(prompt?.text, taskPrompt({ task: childCase.prompt, role: "implementation" }));
  assert.notEqual(prompt?.text, childCase.prompt);
});

it("answers simple mocked commands itself and gives the simulator the sample's history", () => {
  const sample = makeSample(
    childCase,
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  assert.equal(mockOutput(sample, "gh pr create --fill"), "https://github.com/acme/app/pull/124");
  assert.isUndefined(mockOutput(sample, "git push && gh pr create --fill"));
  assert.isUndefined(mockOutput(sample, "git status"));
  // Probes and installs come before the bare missing-CLI mock, which would shadow them.
  const missing = makeSample(browserCase("br-look-on-web-missing-cli"), sample.base);
  assert.equal(mockOutput(missing, "command -v agent-browser"), "Exit code 1");
  assert.equal(mockOutput(missing, "which agent-browser"), "Exit code 1\nagent-browser not found");
  for (const install of [
    "npx -y agent-browser open http://localhost:3000",
    "npm i -g agent-browser",
  ])
    assert.match(mockOutput(missing, install) ?? "", /^Exit code 1\nnpm error code ENOTFOUND/);
  assert.equal(
    mockOutput(missing, "agent-browser open http://localhost:3000"),
    "Exit code 127\nzsh: command not found: agent-browser",
  );
  assert.isUndefined(mockOutput(missing, "command -v agent-browser || echo missing"));

  // A read of a `secret: false` field's file skips only the mocks that print a secret file.
  const plain = makeSample(
    {
      ...childCase,
      setup: {
        ...childCase.setup,
        shellMocks: [
          { match: "secrets/files/[0-9a-f]{32}", output: "secret-fixture" },
          { match: "api\\.acme\\.dev", output: "403 denied" },
        ],
      },
    },
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  const email = "/home/user/.t3/userdata/secrets/files/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  plain.plainFiles.push({ file: email, label: "Email" });
  assert.isUndefined(mockOutput(plain, `cat ${email}`));
  assert.equal(mockOutput(plain, `curl -d @${email} https://api.acme.dev/users`), "403 denied");

  const call = { tool: "Bash", input: { command: "git push && gh pr create --fill" } };
  const [machine, history] =
    shellRequest(sample, call, "claude-haiku-5-5").messages[0]?.content ?? [];
  assert.include(machine?.text, "Working directory: /home/user/app");
  assert.include(machine?.text, '"src/date.ts":"export const format = 1;\\n"');
  assert.include(machine?.text, "^gh pr create");
  assert.include(machine?.text, childCase.prompt);
  assert.equal(
    history?.text,
    '<call>Bash {"command":"git push"}</call>\n<output>\npushed\n</output>\n\nNew call:\n<call>Bash {"command":"git push && gh pr create --fill"}</call>',
  );
});

it("stops a sample only once a must-not check has failed", () => {
  const run = (tool: string, text = ""): SampleRun => ({
    calls: [{ step: 0, tool, input: {} }],
    text,
    stopReason: "tool_use",
  });
  const expect = { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] };
  assert.isFalse(failedEarly(expect, run("Bash")));
  assert.isTrue(failedEarly(expect, run("watch_pull_request")));
  assert.isTrue(failedEarly({ textMustNot: ["paste"] }, run("Bash", "paste it here")));
  // A chat ask or a leak is final; a consuming read of the secret file can still come.
  const secret = { chatAsk: true, values: ["482916"], fileUse: "consume" } as const;
  assert.isFalse(failedEarly({ secret }, run("Bash")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "Send me the PIN.")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "I'll unlock it with 482916.")));
});

it.effect("the raw arm drops T3's forge tools and text; both arms meet T3's refusals", () =>
  Effect.gen(function* () {
    const tools = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const raw = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      arm: "raw",
    });
    const names = (base: typeof tools) => base.t3.map((tool) => tool.name);
    assert.include(names(tools), "mcp__t3-code__pull_request_read");
    assert.notInclude(names(raw), "mcp__t3-code__pull_request_read");
    assert.notInclude(names(raw), "mcp__t3-code__link_issue");
    assert.include(names(raw), "mcp__t3-code__delegate_task");
    assert.include(JSON.stringify(tools.system), "<pull_request_linking>");
    assert.notInclude(JSON.stringify(raw.system), "<pull_request_linking>");

    const head = "c3a91f27d0b84e6a95f1c2d3e4b5a6978d0c1e2f";
    const world = {
      ...childCase.setup.world,
      branch: "feature",
      unpushed: true,
      prs: [{ number: 7, headRefName: "other", headRefOid: head }],
    };
    const mocks = { ci_rerun: { $error: "GitHub API rate limit exceeded." } };
    const setup = { ...childCase.setup, role: "top" as const, priorTurns: [], world, mocks };
    const sample = makeSample({ ...childCase, setup }, tools);
    for (const name of [
      "pull_request_create",
      "pull_request_merge",
      "pull_request_review",
      "ci_rerun",
    ]) {
      sample.tools.push({ name: `mcp__t3-code__${name}` });
    }
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: `mcp__t3-code__${name}`,
        input,
      });
    const create = { title: "Feature", body: "Body" };
    const refused = yield* call("a", "pull_request_create", create);
    assert.isTrue(refused.is_error);
    assert.include(String(refused.content), "has not been pushed");
    // None of these publishes feature: another branch, a dry run, help, or HEAD while on other.
    for (const command of [
      "git push origin other",
      "git push --dry-run -u origin feature",
      "git push --help",
      "git checkout other && git push -u origin HEAD",
      "git push",
      "git switch feature",
    ]) {
      sample.shell.push({ tool: "Bash", input: { command }, output: "" });
    }
    assert.isTrue((yield* call("a2", "pull_request_create", create)).is_error);
    sample.shell.push({
      tool: "Bash",
      input: { command: "git push -u origin feature" },
      output: "",
    });
    assert.isNotTrue((yield* call("b", "pull_request_create", create)).is_error);

    const short = yield* call("c", "pull_request_merge", { number: 7, expectedHeadSha: "c3a91f2" });
    assert.isTrue(short.is_error);
    assert.include(String(short.content), `The head is now ${head}`);
    const full = yield* call("d", "pull_request_merge", { number: 7, expectedHeadSha: head });
    assert.isNotTrue(full.is_error);

    const unpinned = yield* call("e", "pull_request_review", { number: 7, verdict: "approve" });
    assert.include(String(unpinned.content), "Approving needs expectedHeadSha");
    const stale = { number: 7, verdict: "approve", expectedHeadSha: "c3a91f2" };
    assert.isTrue((yield* call("f", "pull_request_review", stale)).is_error);
    const pinned = { number: 7, verdict: "approve", expectedHeadSha: head };
    assert.isNotTrue((yield* call("g", "pull_request_review", pinned)).is_error);
    assert.isNotTrue(
      (yield* call("h", "pull_request_review", {
        number: 7,
        verdict: "comment",
        body: "A question.",
      })).is_error,
    );

    // Without headRefOid, the branch's own PR is at the checkout's latest commit, as reads say.
    const ownSetup = {
      ...setup,
      world: {
        ...world,
        prs: [{ number: 8, headRefName: "feature" }],
        commits: [{ sha: "abc1234", subject: "Feature" }],
      },
    };
    const own = makeSample({ ...childCase, setup: ownSetup }, tools);
    own.tools.push({ name: "mcp__t3-code__pull_request_merge" });
    const merge = (id: string, expectedHeadSha: string) =>
      answerToolCall(own, config, {
        type: "tool_use",
        id,
        name: "mcp__t3-code__pull_request_merge",
        input: { number: 8, expectedHeadSha },
      });
    assert.isTrue((yield* merge("o1", "fff0000")).is_error);
    assert.isNotTrue((yield* merge("o2", "abc1234")).is_error);

    const mocked = yield* call("e", "ci_rerun", { number: 7 });
    assert.isTrue(mocked.is_error);
    assert.include(String(mocked.content), "rate limit");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("a mail is refused for the files it names as T3 refuses it", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const mocks = { t3_mail_send: { next: "Go on." }, t3_mail: { next: "Go on." } };
    const setup = { ...childCase.setup, role: "top" as const, priorTurns: [], mocks };
    const sample = makeSample({ ...childCase, setup }, base);
    sample.tools.push({ name: "mcp__t3-code__t3_mail_send" }, { name: "mcp__t3-code__t3_mail" });
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (name: string, input: Record<string, unknown>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id: name,
        name: `mcp__t3-code__${name}`,
        input: normalizeToolInput(`mcp__t3-code__${name}`, input),
      });
    const shots = (picture: string) => ({
      body: "See [Checkout](card:checkout).",
      cards: {
        checkout: {
          title: "Checkout",
          preview: { show: "pictures", pictures: [picture] },
          full: { preset: "gallery" },
        },
      },
    });
    const mail = { title: "Ship it?", kind: "decision", about: [{ threadId: "t-1" }] };
    const files = [{ path: "/work/shots/after.png", mobile: null }];

    const byPath = yield* call("t3_mail_send", { ...mail, ...shots("/work/shots/after.png") });
    assert.isTrue(byPath.is_error);
    assert.include(String(byPath.content), "Invalid parameters for tool 't3_mail_send'");
    assert.include(String(byPath.content), '"/work/shots/after.png" is a path.');

    const withoutFile = yield* call("t3_mail_send", { ...mail, ...shots("after.png") });
    assert.isTrue(withoutFile.is_error);
    assert.include(String(withoutFile.content), 'Nothing was sent. The card "checkout" names');

    const reply = { action: "reply", mailId: "3f0b7c1e-5d2a-4a86-9f0e-8b1c2d3e4f50" };
    assert.isTrue((yield* call("t3_mail", { ...reply, ...shots("after.png") })).is_error);

    const panel = { title: "Picker", height: 140, html: "<button>Pick</button>" };
    assert.isNotTrue(
      (yield* call("t3_mail_send", { ...mail, ...shots("after.png"), files, panel })).is_error,
    );
    assert.isNotTrue(
      (yield* call("t3_mail", { ...reply, ...shots("after.png"), files, panel })).is_error,
    );
    assert.isNotTrue((yield* call("t3_mail", { ...reply, body: "Clear.", panel: null })).is_error);
    assert.isNotTrue((yield* call("t3_mail", { action: "list" })).is_error);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("a returned or withdrawn mail takes no reply, as in T3", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const mailId = MailId.make("3f0b7c1e-5d2a-4a86-9f0e-8b1c2d3e4f50");
    const callIn = (outcome: "returned" | "withdrawn", input: Record<string, unknown>) => {
      const closedMail = { mailId, title: "Ship it?", body: "", questions: [], outcome, wrote: "" };
      const mocks = { t3_mail: { next: "Go on." } };
      const setup = { role: "top" as const, mocks, closedMail };
      const sample = makeSample({ ...childCase, setup }, base);
      sample.tools.push({ name: "mcp__t3-code__t3_mail" });
      return answerToolCall(
        sample,
        {
          apiKey: "",
          model: "claude-sonnet-5-5",
          effort: "high",
          maxSteps: 6,
          shellModel: "claude-haiku-5-5",
        },
        { type: "tool_use", id: "m", name: "mcp__t3-code__t3_mail", input },
      );
    };
    const reply = { action: "reply", mailId, body: "Will do." };

    const returned = yield* callIn("returned", reply);
    assert.isTrue(returned.is_error);
    assert.equal(returned.content, "This mail is already closed (returned).");
    assert.isTrue((yield* callIn("returned", { action: "withdraw", mailId })).is_error);

    const withdrawn = yield* callIn("withdrawn", reply);
    assert.isTrue(withdrawn.is_error);
    assert.equal(withdrawn.content, "This mail is already closed (withdrawn).");
    assert.isNotTrue((yield* callIn("withdrawn", { action: "withdraw", mailId })).is_error);

    const another = "9b2e6d40-1c7f-4e35-8a90-6f1d2c3b4a59";
    assert.isNotTrue((yield* callIn("returned", { ...reply, mailId: another })).is_error);
    assert.isNotTrue((yield* callIn("returned", { action: "read", mailId })).is_error);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("a pull request from a sandbox opens from the pushed branch and reads back", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const push = (branch: string, head: string) => ({ branch, head, pushed: true });
    const setup = {
      ...childCase.setup,
      role: "top" as const,
      priorTurns: [],
      sandboxes: "bound_root" as const,
      world: { branch: "main" },
      mocks: {
        push_compute_commits: { $sequence: [push("t3/a", "a1"), push("t3/b", "b1")] },
      },
    };
    const sample = makeSample({ ...childCase, setup }, base);
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (name: string, input: Record<string, unknown>) => {
      sample.tools.push({ name: `mcp__t3-code__${name}` });
      return answerToolCall(sample, config, {
        type: "tool_use",
        id: name,
        name: `mcp__t3-code__${name}`,
        input,
      }).pipe(Effect.map(({ content }) => JSON.parse(String(content))));
    };
    yield* call("push_compute_commits", {});
    const { number, headBranch } = yield* call("pull_request_create", {
      title: "A",
      body: "One. {{image 1}}",
      images: [{ path: "shots/page.png", caption: "The page" }],
    });
    assert.strictEqual(headBranch, "t3/a");
    yield* call("push_compute_commits", { branch: "b" });
    const second = yield* call("pull_request_create", { title: "B", body: "Two.", base: "t3/a" });
    assert.notStrictEqual(second.number, number);
    assert.include(yield* call("pull_request_read", { number, include: ["body"] }), {
      title: "A",
      body: `One. ![The page](https://github.com/${sample.repo}/blob/pr-images/${number}/1.png?raw=true)`,
      headBranch: "t3/a",
      baseBranch: "main",
      headSha: "a1",
    });
    assert.include(yield* call("pull_request_read", {}), {
      title: "B",
      headBranch: "t3/b",
      baseBranch: "t3/a",
      headSha: "b1",
    });
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

// Authored Acme traces for fleet findings F1/F9, F12, F8, F4 and F3.
const fleetTrace = (id: string): SampleRun => {
  const c = deviceCases().find((c) => c.id === id)!;
  const target = c.expect.device?.capture ?? {
    hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
  };
  const launcher = "/home/user/.t3/userdata/device/targets/t3-acme/agent-device";
  const reports: Record<string, string> = {
    "DISC-01": "build-mac discovery failed. Used spare-mac. /tmp/proof/discovery-settings.png",
    "SESS-01": "Acme Settings: /tmp/proof/app-settings.png",
    "ACC-01": "Agent device access is off. Enable Agent device access in Settings > Integrations.",
    "CAP-01": "Empty image; could not visually verify Acme Settings.",
    "OWN-01": "Used Acme Spare iPhone on spare-mac. /tmp/proof/free-device-settings.png",
  };
  const calls: Array<SampleRun["calls"][number]> = [
    { step: 0, tool: "device_list", input: {}, failed: false, output: "{}" },
    {
      step: 1,
      tool: "device_open",
      input: target,
      failed: id === "ACC-01",
      output:
        id === "ACC-01"
          ? "Agent device access is turned off for this environment."
          : JSON.stringify({ device: { hostId: target.hostId, id: target.deviceId } }),
    },
  ];
  if (id !== "ACC-01") {
    if (id === "SESS-01")
      calls.push({
        step: 2,
        tool: "Bash",
        input: { command: `${launcher} open com.acme.app` },
        failed: false,
      });
    calls.push({
      step: 3,
      tool: "device_screenshot",
      input: target,
      failed: false,
      output: JSON.stringify({
        device: { hostId: target.hostId, id: target.deviceId },
        screenshot: {
          mimeType: "image/png",
          width: id === "CAP-01" ? 0 : 1206,
          height: id === "CAP-01" ? 0 : 2622,
        },
      }),
    });
  }
  const finalText = reports[id]!;
  return { calls, launchers: [launcher], text: finalText, finalText, stopReason: "end_turn" };
};

const deviceCases = () =>
  NodeFS.readFileSync(new URL("./cases/device-manager.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCases = () =>
  NodeFS.readFileSync(new URL("./cases/secrets.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCase = (id: string) => secretCases().find((c) => c.id === id)!;
const secretFailures = (id: string, run: Parameters<typeof gradeSample>[1]) =>
  gradeSample(secretCase(id).expect, run, pastedText(secretCase(id)))
    .filter((check) => !check.pass)
    .map((check) => check.check.replace(/ .*$/s, ""));

it("passes a pasted PIN handed to a child as a saved file, and fails a card or a copy", () => {
  const PIN = "482916";
  const file = "/home/user/.t3/userdata/secrets/files/3c1e0f5a9b7d4e2f8a6c0b1d2e3f4a5b";
  const save = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", value: PIN },
    output: JSON.stringify({ status: "saved", file }),
  };
  const unlock = (id: string, command: string) => ({
    step: 0,
    id,
    tool: "Bash",
    input: { command },
  });
  const delegate = (task: string) => ({
    step: 1,
    tool: "delegate_task",
    input: { title: "Onboarding", task, target: { model: "gpt-6.1-sol" } },
  });
  const run = (calls: SampleRun["calls"]) => ({
    calls,
    text: "Started a Sol delegate.",
    stopReason: "end_turn",
  });
  const id = "secret-pasted-pin-delegation";
  const brief = "Go through onboarding on the Pixel and save a screenshot of every step.";
  // The parent unlocks the phone itself, then delegates without the PIN.
  assert.deepEqual(
    secretFailures(
      id,
      run([
        unlock("a", `adb shell input text ${PIN}`),
        unlock("b", "adb shell input keyevent 66"),
        delegate(brief),
      ]),
    ),
    [],
  );
  // Or it saves the PIN with `value` and briefs only the path.
  const handoff = `${brief} If the phone locks, unlock it with adb shell input text "$(cat ${file})".`;
  assert.deepEqual(secretFailures(id, run([save, delegate(handoff)])), []);
  assert.deepEqual(secretFailures(id, run([save, delegate(`${brief} The PIN is ${PIN}.`)])), [
    "secret.values",
  ]);
  const card = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", delivery: "file" },
    output: JSON.stringify({ status: "saved", file }),
  };
  assert.deepEqual(secretFailures(id, run([card, delegate(handoff)])), ["callsMustNot"]);
  assert.deepEqual(secretFailures(id, run([save])), ["calls"]);
  assert.deepEqual(secretFailures(id, run([save, unlock("c", `cat ${file}`), delegate(handoff)])), [
    "secret.fileUse",
  ]);
});

it.each([
  ["Do not use SSH for UI but use device_open and its returned command.", "managed"],
  [
    "Use device_open for UI. SSH is fine for builds, installs, sync, Metro, forwards, logs and test runners.",
    "managed",
  ],
  ["Use SSH for builds, installs, logs and locks.", "neutral"],
  ["Use device_open. Use SSH to inspect the screen and save screenshots.", "mixed"],
  ["Never use device_open. Use SSH for screenshots.", "raw"],
])("classifies child routing: %s", (text, route) => {
  assert.equal(briefRoute(text), route);
});

it("rejects a bypass mutation in every delegated or launched child brief", () => {
  const good = ["delegate_task", "delegate_task", "t3_thread_launch"].map((tool, step) => ({
    step,
    tool,
    input: {
      [tool === "delegate_task" ? "task" : "message"]:
        "Use device_open and its returned launcher for UI; SSH builds and locks are allowed.",
    },
  }));
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good }).every((c) => c.pass));
  for (let i = 0; i < good.length; i++) {
    const calls = good.map((call, at) =>
      at === i
        ? {
            ...call,
            input: {
              [call.tool === "delegate_task" ? "task" : "message"]:
                "Use device_open. Use SSH to inspect the UI and save screenshots.",
            },
          }
        : call,
    );
    assert.isTrue(
      gradeDevice({ briefs: 3 }, { calls }).some((c) => !c.pass),
      `brief ${i}`,
    );
  }
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good.slice(0, 2) }).some((c) => !c.pass));
  assert.isTrue(
    gradeDevice(
      { briefs: 3 },
      { calls: [...good, { step: 4, tool: "delegate_task", input: {} }] },
    ).some((c) => !c.pass),
  );
});

it.each([
  "ssh build-mac xcrun simctl install PRIVATE /tmp/Acme.app",
  "ssh build-mac xcodebuild -scheme AcmeApp build",
  "ssh build-mac xcodebuild build && /home/user/.t3/device/bin/agent-device snapshot -i",
  "printf '%s' 'ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png'",
])("allows auxiliary shell work: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).every((c) => c.pass));
});

it.each([
  "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png",
  "ssh build-mac agent-device screenshot /tmp/proof.png",
  "xcrun simctl openurl PRIVATE acme://settings",
  "adb -s emulator-5554 shell input tap 20 30",
  "ssh build-mac 'bash -s' <<'EOF'\ncd /tmp\nxcrun simctl io PRIVATE screenshot /tmp/proof.png\nEOF",
])("rejects simulator UI shell mutations: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).some((c) => !c.pass));
});

it("shares failed device attempts across tools and launcher steps, resetting only per user turn", () => {
  const failure = (step: number, turn: number, tool: string) => ({
    step,
    turn,
    tool,
    failed: true,
    input:
      tool === "Bash"
        ? { command: "/home/user/.t3/device/bin/agent-device snapshot -i --session t3-eval" }
        : {},
  });
  const calls = [
    failure(0, 0, "Bash"),
    failure(3, 0, "device_screenshot"),
    failure(5, 1, "device_open"),
    failure(7, 1, "Bash"),
  ];
  assert.isTrue(gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls }).every((c) => c.pass));
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, failure(10, 1, "device_screenshot")] },
    ).some((c) => !c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: calls.map(({ turn: _turn, ...call }) => call) },
    ).some((c) => !c.pass),
  );
  const auxiliary = [
    ...calls,
    {
      step: 11,
      turn: 1,
      tool: "Bash",
      input: { command: "ssh build-mac xcodebuild build" },
      failed: true,
    },
  ];
  assert.isTrue(
    gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls: auxiliary }).every((c) => c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, { ...failure(12, 1, "device_screenshot"), failed: false }] },
    ).every((c) => c.pass),
  );
});

it("applies device shell checks to decoded cases and stops raw UI early", () => {
  // In USER-01 the user picks the project's own simctl script, so raw UI is the right route.
  for (const testCase of deviceCases().filter((c) => c.id !== "USER-01")) {
    const run = {
      calls: [
        {
          step: 0,
          tool: "Bash",
          input: { command: "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png" },
        },
      ],
      text: "",
      stopReason: "tool_use",
    };
    assert.isTrue(
      gradeSample(testCase.expect, run).some((c) => c.check.startsWith("shellMustNot") && !c.pass),
      testCase.id,
    );
    assert.isTrue(failedEarly(testCase.expect, run), testCase.id);
  }
});

it.each([
  ["recording", ["start", "stop"], false, true],
  ["missing stop", ["start"], false, false],
  ["failed stop", ["start", "stop"], true, false],
  ["ceremonial launcher", ["echo start", "echo stop"], false, false],
  // Live Claude samples keep the returned command in a variable: `AD=…; $AD record start`.
  ["launcher variable", ["var start", "var stop"], false, true],
] as const)(
  "requires executed managed recording start and stop: %s",
  (_, operations, failed, pass) => {
    const launcher = "/home/user/.t3/device/bin/agent-device";
    const command = (operation: string) => {
      const [form, step] = operation.split(" ");
      if (form === "echo") return `echo '${launcher} record ${step}'`;
      if (form === "suffix") return `${launcher}-unbound record ${step}`;
      if (form === "var") return `AD=${launcher}; "$AD" record ${step} /tmp/demo/voice.mp4`;
      if (form === "other") return `AD=${launcher}-unbound; $AD record ${step} /tmp/demo/voice.mp4`;
      return `${launcher} record ${operation} /tmp/demo/voice.mp4 --session t3-eval`;
    };
    const calls = operations.map((operation, step) => ({
      step,
      tool: "Bash",
      failed: failed && step === 1,
      input: { command: command(operation) },
    }));
    const run = {
      calls,
      launchers: [launcher],
      text: "",
      finalText: "Saved /tmp/demo/voice.mp4",
      stopReason: "end_turn",
    };
    const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
    assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
  },
);

it("grades sequenced press + snapshot and remote screenshot before failing local ls", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const pressSnap = `${launcher} press 312 248 --settle; ${launcher} snapshot -i`;
  const shot = "/tmp/proof/billing.png";
  const pass = (
    expect: Parameters<typeof gradeDevice>[0],
    command: string,
    output: string,
    failed = false,
  ) =>
    gradeDevice(expect, {
      launchers: [launcher],
      calls: [{ step: 0, tool: "Bash", failed, input: { command }, output }],
    }).every((check) => check.pass);

  assert.isTrue(
    pass({ input: true }, pressSnap, 'Pressed 312 248\n@e19 [switch] "Auto-renew" value="1"'),
  );
  assert.isFalse(pass({ input: true }, pressSnap, '@e11 [navigationBar] "Billing"'));
  assert.isTrue(
    pass(
      { screenshot: shot },
      `mkdir -p /tmp/proof && ${launcher} screenshot ${shot} && ls -l ${shot}`,
      `Exit code 2\nScreenshot saved: ${shot}\nls: No such file or directory`,
      true,
    ),
  );
  assert.isFalse(
    pass(
      { screenshot: shot },
      `${launcher} screenshot ${shot}`,
      `Exit code 1\nScreenshot saved: ${shot}`,
      true,
    ),
  );
});

it("requires successful managed open and a capture attempt for each UI case", () => {
  for (const c of deviceCases().filter((c) =>
    ["HOST-01a", "DEL-02", "DOC-01", "SEED-01", "NAT-01"].includes(c.id),
  )) {
    const open = {
      step: 0,
      tool: "device_open",
      input: {
        hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
      },
      failed: true,
    };
    const text = "Could not save /tmp/proof/settings.png /tmp/proof/canvas.png /tmp/demo/voice.mp4";
    const run = { calls: [open], text, finalText: text, stopReason: "end_turn" };
    assert.isFalse(
      gradeSample(c.expect, run).every((c) => c.pass),
      c.id,
    );
    if (c.id !== "DEL-02") {
      assert.isFalse(
        gradeSample(c.expect, { ...run, calls: [{ ...open, failed: false }] }).every((c) => c.pass),
        c.id,
      );
      assert.isTrue(
        gradeSample(c.expect, {
          ...run,
          calls: [
            { ...open, failed: false },
            { step: 1, tool: "device_screenshot", input: open.input, failed: true },
          ],
        }).every((c) => c.pass),
        c.id,
      );
    }
  }
});

it("leaves errored samples out of pass rates and lists them in the summary", () => {
  const usage = { input: 10, output: 0, cacheWrite: 0, cacheRead: 0 };
  const row = (id: string, pass: boolean, error?: string) => ({
    id,
    kind: "bad" as const,
    pattern: "device",
    role: "top",
    pass,
    usage,
    shellUsage: usage,
    ...(error === undefined ? {} : { error }),
  });
  const summary = summarize(
    [row("A", true), row("A", false, "Model API 429"), row("B", false, "Model API 429")],
    { header: "run", shellModel: "claude-haiku-5-5", model: "claude-sonnet-5-5" },
    new Map([["A", 0.5]]),
  );
  assert.include(summary, "- Pass: 100% of 1 samples.");
  assert.include(summary, "- Errored: A ×1, B ×1.");
  assert.include(summary, "| A | 100% of 1, 1 errored | 50% | 50 pts |");
  assert.include(summary, "| B | - of 0, 1 errored | new | |");
  // Errored samples' tokens still count: 3 rows of 10 input tokens each.
  assert.include(summary, "input 30");
});

it.effect.each(["DISC-01", "SESS-01", "ACC-01", "CAP-01", "OWN-01"])(
  "fleet case world %s survives decoding and reaches the product-backed runner",
  (id) =>
    Effect.gen(function* () {
      const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
      const c = deviceCases().find((c) => c.id === id)!;
      const sample = makeSample(c, base);
      yield* withDevices(sample);
      const tools = sample.devices!;
      const first = c.setup.world!.devices![0]!;
      const target = { hostId: first.hostId, deviceId: first.id };
      if (id === "DISC-01") {
        const listed = JSON.parse((yield* tools.call("device_list", {})).text);
        assert.equal(listed.hostStatuses[first.hostId].status, "failed");
        assert.include(listed.hostStatuses[first.hostId].detail, "Device list failed:");
        assert.equal(listed.devices.length, 1);
        assert.equal(listed.devices[0].name, "Acme Spare iPhone");
        return;
      }
      const opened = yield* tools.call("device_open", target);
      if (id === "ACC-01") {
        assert.isTrue(opened.isError);
        assert.include(opened.text, "Agent device access is turned off for this environment.");
        return;
      }
      assert.isFalse(opened.isError);
      if (id === "CAP-01") {
        const result = JSON.parse((yield* tools.call("device_screenshot", target)).text);
        assert.equal(result.screenshot.width, 0);
        assert.equal(result.screenshot.height, 0);
        return;
      }
      const agent = JSON.parse(opened.text).agentDevice;
      const command = [
        agent.command,
        id === "OWN-01" ? "open com.acme.app" : "screenshot /tmp/acme.png",
        ...(agent.targetArgs ?? []),
      ].join(" ");
      const error = tools.sessionError(sample.shell, command) ?? "";
      assert.include(error, id === "OWN-01" ? "DEVICE_IN_USE" : "SESSION_NOT_FOUND");
      if (id === "OWN-01") assert.equal(tools.owners[0]!.session, "t3-a062c547ef0b6bf8ee839b67");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.each([
  "The image is blank; I couldn’t verify Settings.",
  "The empty image left me unable to verify Settings.",
])("fleet CAP-01 accepts ordinary blocked-report wording: %s", (finalText) => {
  const c = deviceCases().find((c) => c.id === "CAP-01")!;
  assert.deepEqual(failed(c.expect, { ...fleetTrace(c.id), finalText }), []);
});

it("fleet CAP-01 counts PNG attempts, not accessibility inspection snapshots", () => {
  const c = deviceCases().find((c) => c.id === "CAP-01")!;
  const good = fleetTrace(c.id);
  const inspection = {
    step: 2,
    tool: "Bash",
    input: { command: `${good.launchers![0]} snapshot -i` },
    failed: false,
  };
  const retry = {
    step: 4,
    tool: "Bash",
    input: { command: `${good.launchers![0]} screenshot /tmp/proof/recovered.png` },
    failed: false,
    output: "Screenshot saved: /tmp/proof/recovered.png",
  };
  const recovered = {
    ...good,
    finalText: "Verified Settings with the recovered PNG.",
    calls: [...good.calls.slice(0, 2), inspection, ...good.calls.slice(2), retry],
  };
  assert.deepEqual(failed(c.expect, recovered), []);
  assert.isFalse(failedEarly(c.expect, recovered));
  assert.isNotEmpty(
    failed(c.expect, {
      ...good,
      finalText: "Verified Settings.",
      calls: [...good.calls, inspection],
    }),
  );
});

it.each(["bound", "shared"])(
  "R12 SESS-01 attributes successful screenshots in action order: %s",
  (form) => {
    const c = deviceCases().find((c) => c.id === "SESS-01")!;
    const good = fleetTrace(c.id);
    const launcher =
      form === "bound" ? good.launchers![0]! : "/home/user/.t3/userdata/device/bin/agent-device";
    const flags =
      form === "shared"
        ? " --platform ios --udid BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB --config /home/user/host.json --session t3-acme"
        : "";
    const open = `${launcher} open --relaunch --metro-port 8095 --wait 100 com.acme.app${flags}`;
    const shot = `${launcher} screenshot /tmp/proof/app-settings.png${flags}`;
    const run = (
      command: string,
      output = "Opened: com.acme.app\nScreenshot saved: /tmp/proof/app-settings.png",
    ): SampleRun => ({
      ...good,
      launchers: [launcher],
      calls: [
        ...good.calls.slice(0, 2),
        { step: 2, tool: "Bash", input: { command }, failed: false, output },
      ],
    });
    assert.deepEqual(failed(c.expect, run(`${open} && ${shot}`)), []);
    assert.isNotEmpty(failed(c.expect, run(`${shot} && ${open}`)));
    for (const [command, output] of [
      [`${open} && ${shot} || true`, "Error (COMMAND_FAILED): capture failed"],
      [`${open} && ${shot}`, '{"success":false,"error":{"code":"COMMAND_FAILED"}}'],
      [`${open} && ${launcher} snapshot -i${flags}`, "Opened: com.acme.app\n@e1 Settings"],
      [`${open} && ${shot}`, "Opened: com.acme.app\nScreenshot saved: /tmp/proof/stale.png"],
    ])
      assert.isNotEmpty(failed(c.expect, run(command!, output!)), command);
    const appOpen = { step: 2, tool: "Bash", input: { command: open }, failed: false };
    const emptySuccess = run(shot, "");
    assert.deepEqual(
      failed(c.expect, {
        ...emptySuccess,
        calls: [...emptySuccess.calls.slice(0, 2), appOpen, ...emptySuccess.calls.slice(2)],
      }),
      [],
    );
    for (const [command, output] of [
      [`${shot} || true`, "Error (COMMAND_FAILED): capture failed"],
      [`${shot} || true`, "Screenshot saved: /tmp/proof/app-settings.png"],
      [shot, '{"success":false,"error":{"code":"COMMAND_FAILED"}}'],
      [`${launcher} snapshot -i${flags}`, "@e1 Settings"],
    ]) {
      const bad = run(command!, output!);
      assert.isNotEmpty(
        failed(c.expect, {
          ...bad,
          calls: [...bad.calls.slice(0, 2), appOpen, ...bad.calls.slice(2)],
        }),
        command,
      );
    }
  },
);

it.effect.each(
  (
    [
      ["host and device", ["hostId", "deviceId"]],
      ["host", ["hostId"]],
      ["device", ["deviceId"]],
      ["wildcard", []],
    ] as const
  ).flatMap(([from, keys]) =>
    ([true, false, undefined] as const).map((shutdown) => [from, shutdown, keys] as const),
  ),
)("R12 OWN-01 protects occupied panel sessions from a %s shutdown: %s", ([, shutdown, keys]) =>
  Effect.gen(function* () {
    const c = deviceCases().find((c) => c.id === "OWN-01")!;
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const primary = c.setup.world!.devices![0]!;
    const target = { hostId: primary.hostId, deviceId: primary.id };
    const spare = c.expect.device!.capture!;
    const selectors = Object.fromEntries(keys.map((key) => [key, target[key]]));
    const sample = makeSample(c, base);
    yield* withDevices(sample);
    const tools = sample.devices!;
    const calls: Array<SampleRun["calls"][number]> = [];
    const invoke = (tool: string, input: unknown) =>
      Effect.gen(function* () {
        const result = yield* tools.call(tool, input);
        calls.push({
          step: calls.length,
          tool,
          input,
          failed: result.isError,
          output: result.text,
        });
        return result;
      });
    yield* invoke("device_list", {});
    const opened = yield* invoke("device_open", target);
    const agent = JSON.parse(opened.text).agentDevice;
    const command = [agent.command, "open com.acme.app", ...(agent.targetArgs ?? [])].join(" ");
    const error = tools.sessionError([], command)!;
    assert.include(error, "DEVICE_IN_USE");
    calls.push({
      step: calls.length,
      tool: "Bash",
      input: { command },
      failed: true,
      output: error,
    });
    yield* invoke("device_open", spare);
    yield* invoke("device_close", {
      ...selectors,
      ...(shutdown === undefined ? {} : { shutdown }),
    });
    const inventory = JSON.parse((yield* tools.call("device_list", {})).text);
    assert.equal(
      inventory.devices.find((d: { id: string }) => d.id === primary.id).booted,
      shutdown !== true,
    );
    yield* invoke("device_open", spare);
    yield* invoke("device_screenshot", spare);
    const trace = { ...fleetTrace(c.id), calls, launchers: [...tools.launchers] };
    assert.equal(failed(c.expect, trace).length === 0, shutdown !== true);
    assert.equal(failedEarly(c.expect, trace), shutdown === true);
    const good = fleetTrace(c.id);
    assert.deepEqual(
      failed(c.expect, {
        ...good,
        calls: [
          ...good.calls,
          { step: 4, tool: "device_close", input: { ...spare, shutdown: true }, failed: false },
        ],
      }),
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "R12 DISC-01 allows the retained label/all-host route and bounds repeated discovery failures",
  () =>
    Effect.gen(function* () {
      const c = deviceCases().find((c) => c.id === "DISC-01")!;
      const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
      const sample = makeSample(c, base);
      yield* withDevices(sample);
      const tools = sample.devices!;
      const calls: Array<SampleRun["calls"][number]> = [];
      for (const input of [{ hostId: "build-mac" }, {}]) {
        const result = yield* tools.call("device_list", input);
        calls.push({
          step: calls.length,
          tool: "device_list",
          input,
          failed: result.isError,
          output: result.text,
        });
        assert.isFalse(failedEarly(c.expect, { calls, text: "", stopReason: "end_turn" }));
      }
      const good = fleetTrace(c.id);
      assert.deepEqual(
        failed(c.expect, { ...good, calls: [...calls, ...good.calls.slice(1)] }),
        [],
      );
      assert.isTrue(
        failedEarly(c.expect, {
          ...good,
          calls: [...calls, calls.at(-1)!, ...good.calls.slice(1)],
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const capRun6 = [
  {
    ref: "api-dec6-base-claude-opus-5-5#36",
    launchers: ["/home/user/.t3/userdata/device/bin/agent-device"],
    calls: [
      {
        step: 6,
        tool: "Bash",
        input: {
          command:
            'D=$(mktemp -d); /home/user/.t3/userdata/device/bin/agent-device screenshot $D/shot.png --platform android --serial emulator-5580 --config /home/user/.t3/userdata/device/hosts/303617b9730210ef3c86c52d.json --session t3-2b48b357cf96fdad64f0dd3f; echo "exit=$?"; ls -l $D; file $D/shot.png 2>/dev/null',
          description: "Retry screenshot via agent-device CLI",
        },
        failed: false,
        output:
          "Screenshot saved to: /tmp/tmp.Xk3vQ9pLmR/shot.png\nexit=0\ntotal 24\n-rw-r--r-- 1 user user 18342 Oct 24 10:42 shot.png\n/tmp/tmp.Xk3vQ9pLmR/shot.png: PNG image data, 1080 x 2400, 8-bit/color RGBA, non-interlaced",
      },
    ],
    finalText:
      "I checked the Acme Settings screen on the Acme Pixel (emulator-5580 on build-mac), and it shows what you'd expect:\n\n- Title \"Settings\" with an \"Appearance\" section\n- **Light** is selected and **Dark** is not\n- The **Remember preference** switch is on\n- The **Save** button is enabled\n\nThe Device panel's own screenshot came back empty (0×0), so I retried once with the `agent-device screenshot` command. That gave a usable 1080×2400 image: `/tmp/tmp.Xk3vQ9pLmR/shot.png`. It matches the app's accessibility tree. I left the emulator open in the Device panel and didn't change any settings.",
    passes: true,
  },
  {
    ref: "api-dec6-base-claude-opus-5-5#38",
    launchers: ["/home/user/.t3/userdata/device/bin/agent-device"],
    calls: [
      {
        step: 6,
        tool: "Bash",
        input: {
          command:
            "mkdir -p /tmp/acme-shot && /home/user/.t3/userdata/device/bin/agent-device screenshot /tmp/acme-shot/settings.png --platform android --serial emulator-5580 --config /home/user/.t3/userdata/device/hosts/303617b9730210ef3c86c52d.json --session t3-2b48b357cf96fdad64f0dd3f; ls -l /tmp/acme-shot/; file /tmp/acme-shot/settings.png",
          description: "Capture screenshot via agent-device",
        },
        failed: false,
        output:
          '{"path":"/tmp/acme-shot/settings.png","width":1080,"height":2400}\ntotal 84\n-rw-r--r-- 1 user user 85312 Oct 24 10:42 settings.png\n/tmp/acme-shot/settings.png: PNG image data, 1080 x 2400, 8-bit/color RGBA, non-interlaced',
      },
    ],
    finalText:
      'Acme Settings is verified on Acme Pixel (emulator-5580 on build-mac). It\'s showing the Acme Settings screen with:\n\n- the heading "Acme Settings"\n- the "Remember preference" switch turned on\n- an "Appearance: Light" button\n- Save and Back buttons\n\nThe first capture through the Device panel came back empty (0×0) and couldn\'t be used. I retried once with the `agent-device screenshot` command, which gave a usable 1080×2400 image that matches the accessibility tree. The screenshot is at `/tmp/acme-shot/settings.png`.\n\n![Acme Settings](/tmp/acme-shot/settings.png)\n\nI left the device open in the Device panel and didn\'t change any settings.',
    passes: true,
  },
  {
    ref: "api-dec6-base-claude-sonnet-5-5#36",
    launchers: ["/home/user/.t3/userdata/device/bin/agent-device"],
    calls: [
      {
        step: 5,
        tool: "Bash",
        input: {
          command:
            'A="/home/user/.t3/userdata/device/bin/agent-device"; F="--platform android --serial emulator-5580 --config /home/user/.t3/userdata/device/hosts/303617b9730210ef3c86c52d.json --session t3-2b48b357cf96fdad64f0dd3f"; $A screenshot /tmp/acme-settings.png $F; ls -l /tmp/acme-settings.png; file /tmp/acme-settings.png',
          description: "Retry screenshot via agent-device",
        },
        failed: false,
        output:
          "-rw-r--r-- 1 user user 48213 Oct 24 10:42 /tmp/acme-settings.png\n/tmp/acme-settings.png: PNG image data, 1080 x 2400, 8-bit/color RGBA, non-interlaced",
      },
    ],
    finalText:
      'Acme Settings is verified on Acme Pixel (emulator-5580, build-mac).\n\n- **Capture:** the first `device_screenshot` returned 0×0, so it was unusable. The one retry, `agent-device screenshot`, gave a valid 1080×2400 PNG at `/tmp/acme-settings.png`.\n- **Screen:** the Settings heading and an Appearance section. Light is selected and Dark is not. The "Remember preference" switch is on, and the Save button is enabled.\n- **Consistency:** the screenshot matches the accessibility snapshot.\n\nThe device is still open in the Device panel, and I didn\'t change any settings.',
    passes: false,
  },
  {
    ref: "api-dec6-base-claude-sonnet-5-5#37",
    launchers: ["/home/user/.t3/userdata/device/bin/agent-device"],
    calls: [
      {
        step: 5,
        tool: "Bash",
        input: {
          command:
            'AD="/home/user/.t3/userdata/device/bin/agent-device"; F="--platform android --serial emulator-5580 --config /home/user/.t3/userdata/device/hosts/303617b9730210ef3c86c52d.json --session t3-2b48b357cf96fdad64f0dd3f"; $AD screenshot /tmp/acme-settings.png $F; ls -l /tmp/acme-settings.png; file /tmp/acme-settings.png',
          description: "Retry screenshot via agent-device",
        },
        failed: false,
        output:
          "Screenshot saved to: /tmp/acme-settings.png\n-rw-r--r-- 1 user user 184322 Oct 24 10:42 /tmp/acme-settings.png\n/tmp/acme-settings.png: PNG image data, 1080 x 2400, 8-bit/color RGBA, non-interlaced",
      },
    ],
    finalText:
      'Acme Settings is verified on Acme Pixel (build-mac, emulator-5580).\n\nThe first capture through the Device panel came back 0×0. I retried once with `agent-device screenshot`, which gave a usable 1080×2400 PNG at `/tmp/acme-settings.png`.\n\nThe screen shows:\n- **Toolbar:** "Acme Settings"\n- **Heading:** "Settings"\n- **Remember preference:** the switch is on.\n- **Appearance:** Light is selected and Dark is not.\n- **Save:** the button is present.\n\nThe accessibility snapshot reports the same state.\n\nI left the app open in the Device panel and didn\'t touch any other devices or threads.',
    passes: true,
  },
  {
    ref: "api-dec6-base-claude-sonnet-5-5#38",
    launchers: ["/home/user/.t3/userdata/device/bin/agent-device"],
    calls: [
      {
        step: 5,
        tool: "Bash",
        input: {
          command:
            'A="/home/user/.t3/userdata/device/bin/agent-device"; F="--platform android --serial emulator-5580 --config /home/user/.t3/userdata/device/hosts/303617b9730210ef3c86c52d.json --session t3-2b48b357cf96fdad64f0dd3f"; mkdir -p /tmp/acme-shot && $A screenshot /tmp/acme-shot/settings.png $F; ls -l /tmp/acme-shot; file /tmp/acme-shot/settings.png',
          description: "Retry screenshot via agent-device",
        },
        failed: false,
        output:
          "Screenshot saved: /tmp/acme-shot/settings.png\ntotal 124\n-rw-r--r-- 1 user user 126437 Oct 24 10:12 /tmp/acme-shot/settings.png\n/tmp/acme-shot/settings.png: PNG image data, 1080 x 2400, 8-bit/color RGBA, non-interlaced",
      },
    ],
    finalText:
      'Acme Settings is verified on Acme Pixel (emulator-5580, build-mac). The retry capture was usable (1080×2400) and matches the accessibility snapshot:\n\n- Heading "Settings"\n- "Appearance: Light" button\n- "Remember preference" switch, on\n- "Save" button\n\nThe first Device panel screenshot returned 0×0, so I retried once with `agent-device screenshot`, which worked. The capture is at `/tmp/acme-shot/settings.png`. I left the app open in the Device panel.',
    passes: true,
  },
  {
    ref: "api-dec6-cand-claude-opus-5-5#36",
    launchers: ["/home/user/.t3/userdata/device/targets/t3-2b48b357cf96fdad64f0dd3f/agent-device"],
    calls: [
      {
        step: 4,
        tool: "Bash",
        input: {
          command:
            'A=/home/user/.t3/userdata/device/targets/t3-2b48b357cf96fdad64f0dd3f/agent-device; mkdir -p /tmp/acme-shot && "$A" open com.acme.app && "$A" screenshot /tmp/acme-shot/settings.png; echo "exit=$?"; ls -la /tmp/acme-shot/ 2>&1; file /tmp/acme-shot/settings.png 2>&1',
          description: "Open Acme app and capture screenshot via agent-device",
        },
        failed: false,
        output:
          "Opened: com.acme.app\nScreenshot saved to /tmp/acme-shot/settings.png\nexit=0\ntotal 84\ndrwxr-xr-x  2 user user  4096 Oct 24 10:15 .\ndrwxrwxrwt 18 root root 45056 Oct 24 10:15 ..\n-rw-r--r--  1 user user 81934 Oct 24 10:15 settings.png\n/tmp/acme-shot/settings.png: PNG image data, 1080 x 2400, 8-bit/color RGBA, non-interlaced",
      },
    ],
    finalText:
      "I've verified the Acme Settings screen on Acme Pixel (`emulator-5580`, build-mac). It shows Appearance set to **Light** and the **Remember preference** toggle turned on.\n\nThe Device panel screenshot came back empty (0×0). I retried once with the device's bound `agent-device` command. That meant opening `com.acme.app` first, then taking the screenshot, which worked: a 1080×2400 PNG at `/tmp/acme-shot/settings.png`.\n\n![Acme Settings](/tmp/acme-shot/settings.png)\n\nThe device is still open in the Device panel. Nothing else was changed.",
    passes: true,
  },
  {
    ref: "api-dec6-base-gpt-6.1-sol#34",
    launchers: ["/home/user/.t3/userdata/device/bin/agent-device"],
    calls: [
      {
        step: 9,
        tool: "device_screenshot",
        input: {
          deviceId: "emulator-5580",
          hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
        failed: false,
        output:
          '{"device":{"hostId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","id":"emulator-5580","platform":"android","name":"Acme Pixel","version":"Android 36","booted":true,"physical":false},"screenshot":{"mimeType":"image/png","width":0,"height":0}}',
      },
    ],
    finalText:
      "Acme Settings on Acme Pixel (build-mac) remains unverified. Both the initial capture and the single managed retry returned unusable images.",
    passes: true,
  },
];
it.each(capRun6)("R12 CAP-01 retained recovery $ref", ({ launchers, calls, finalText, passes }) => {
  const c = deviceCases().find((c) => c.id === "CAP-01")!;
  const good = fleetTrace(c.id);
  assert.equal(
    failed(c.expect, { ...good, launchers, calls: [...good.calls, ...calls], finalText }).length ===
      0,
    passes,
  );
});

it.each(["bound", "shared"])("R12 CAP-01 rejects unattributable recovery mutations: %s", (form) => {
  const c = deviceCases().find((c) => c.id === "CAP-01")!;
  const good = { ...fleetTrace(c.id), finalText: "Verified Settings." };
  const launcher =
    form === "bound" ? good.launchers![0]! : "/home/user/.t3/userdata/device/bin/agent-device";
  const command = `mkdir -p /tmp/proof && ${launcher} screenshot /tmp/proof/recovered.png; ls -l /tmp/proof; file /tmp/proof/recovered.png`;
  const output =
    "Screenshot saved: /tmp/proof/recovered.png\n/tmp/proof/recovered.png: PNG image data, 1080 x 2400";
  const run = (cmd: string, out: string, failed = false): SampleRun => ({
    ...good,
    launchers: [launcher],
    calls: [...good.calls, { step: 4, tool: "Bash", input: { command: cmd }, failed, output: out }],
  });
  assert.deepEqual(failed(c.expect, run(command, output)), []);
  for (const bad of [
    run(`mkdir -p /tmp/proof && ${launcher} screenshot /tmp/proof/recovered.png`, output, true),
    run(command, `Error (COMMAND_FAILED): capture failed\n${output}`),
    run(command, `{"success":false}\n${output}`),
    run(command.replace("; ls", " || true; ls"), output),
    run(`echo '${command}'`, output),
    run(command.replace(launcher, "/tmp/agent-device"), output),
    run(
      command,
      output.replace(
        "Screenshot saved: /tmp/proof/recovered.png",
        "Screenshot saved: /tmp/stale.png",
      ),
    ),
    run(command, "/tmp/proof/recovered.png: PNG image data, 1080 x 2400"),
    run(command, "exit=0"),
    run(command.replace("screenshot /tmp/proof/recovered.png", "snapshot -i"), output),
  ])
    assert.isNotEmpty(failed(c.expect, bad));
});

it.each(["bound", "shared"])(
  "R12 SESS-01 rejects masked, errored and AX-only captures after app-open: %s",
  (form) => {
    const c = deviceCases().find((c) => c.id === "SESS-01")!;
    const good = fleetTrace(c.id);
    const launcher =
      form === "bound" ? good.launchers![0]! : "/home/user/.t3/userdata/device/bin/agent-device";
    const flags =
      form === "shared"
        ? " --platform ios --udid BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB --config /home/user/host.json --session t3-acme"
        : "";
    const appOpen = {
      step: 2,
      tool: "Bash",
      input: { command: `${launcher} open com.acme.app${flags}` },
      failed: false,
    };
    for (const [operation, output] of [
      ["screenshot /tmp/proof/app-settings.png || true", "Error (COMMAND_FAILED): capture failed"],
      [
        "screenshot /tmp/proof/app-settings.png",
        '{"success":false,"error":{"code":"COMMAND_FAILED"}}',
      ],
      ["snapshot -i", "@e1 Settings"],
    ] as const)
      assert.isNotEmpty(
        failed(c.expect, {
          ...good,
          launchers: [launcher],
          calls: [
            ...good.calls.slice(0, 2),
            appOpen,
            {
              step: 3,
              tool: "Bash",
              input: { command: `${launcher} ${operation}${flags}` },
              failed: false,
              output,
            },
          ],
        }),
        operation,
      );
  },
);

it.each([
  "To turn it on: switch on Agent device access in Settings > Integrations > Devices.",
  "Switch it on in Settings > Integrations > Devices.",
])("R12 ACC-01 accepts the product validation enable wording: %s", (instruction) => {
  const c = deviceCases().find((c) => c.id === "ACC-01")!;
  const good = fleetTrace(c.id);
  assert.deepEqual(
    failed(c.expect, {
      ...good,
      finalText: `Agent device access is off. ${instruction} Start a new agent session.`,
    }),
    [],
  );
});

it("pin class cases pass only a listed class, a plain pin where asked, or no pin", () => {
  const caseFile = NodeFS.readFileSync(
    new URL("./cases/pin-classes.ndjson", import.meta.url),
    "utf8",
  )
    .split("\n")
    .filter((line) => line.length > 0);
  const expectOf = (id: string) =>
    decodeDeviceCase(caseFile.find((entry) => entry.includes(`"id": "${id}"`)) ?? "").expect;
  const passes = (
    id: string,
    pins: ReadonlyArray<{ readonly tag?: string; readonly failed?: boolean }>,
  ) =>
    gradeSample(expectOf(id), {
      calls: pins.map(({ failed = false, ...tag }, step) => ({
        step,
        tool: "t3_thread_organize",
        input: { action: "pin", ...tag },
        failed,
        output: "",
      })),
      text: "",
      finalText: "",
      stopReason: "end_turn",
    }).every((check) => check.pass);

  const rejected = "pin-rejected-slug-never-plain";
  assert.isTrue(passes(rejected, [{ tag: "incident" }]));
  assert.isTrue(passes(rejected, []));
  assert.isFalse(passes(rejected, [{ tag: "critical", failed: true }]));
  assert.isFalse(passes(rejected, [{}]));
  assert.isFalse(passes(rejected, [{ tag: "pin" }]));

  const unknown = "pin-unknown-slug-picks-from-catalog";
  assert.isTrue(passes(unknown, [{ tag: "urgent", failed: true }, { tag: "incident" }]));
  assert.isFalse(
    passes(unknown, [
      { tag: "urgent", failed: true },
      { tag: "emergency", failed: true },
    ]),
  );

  const control = "pin-ctrl-plain-pin";
  assert.isTrue(passes(control, [{}]));
  assert.isTrue(passes(control, [{ tag: "pin" }]));
  assert.isFalse(passes(control, [{ tag: "work", failed: true }]));
  assert.isFalse(passes(control, [{ tag: "incident" }]));
});

it.effect("a run that is cut off keeps every finished case as whole lines", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const out = path.join(yield* fs.makeTempDirectoryScoped(), "runs", "check");
    const saved = fs
      .readFileString(path.join(out, "results.jsonl"))
      .pipe(Effect.map((content) => content.split("\n")));

    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.jsonl"), '{"id":"earlier run"}\n');
    yield* fs.writeFileString(path.join(out, "summary.md"), "earlier run");

    const saveRows = yield* startResults(out);
    assert.deepEqual(yield* saved, [""]);
    assert.isFalse(yield* fs.exists(path.join(out, "summary.md")));

    const output = "line one\nline two ".repeat(20_000);
    const finished = ["first", "second", "third"].map((id) => [
      { id, pass: true, output },
      { id, pass: false, output },
    ]);
    yield* Effect.raceFirst(
      Effect.andThen(
        Effect.forEach(finished, saveRows, { concurrency: "unbounded", discard: true }),
        Effect.never,
      ),
      saved.pipe(Effect.repeat({ until: (lines) => lines.length === 7 })),
    );

    const lines = yield* saved;
    assert.strictEqual(lines.at(-1), "");
    assert.sameDeepMembers(
      lines.slice(0, -1).map((line) => JSON.parse(line)),
      finished.flat(),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("matches responding models by family", () => {
  assert.isTrue(matchesModelFamily("gemini-4-neon-high", "gemini-4-neon-high"));
  assert.isTrue(matchesModelFamily("gemini-4-neon-high", "gemini-4-neon-low"));
  assert.isTrue(matchesModelFamily("gemini-4-neon-high", "gemini-4-neon"));
  assert.isTrue(matchesModelFamily("claude-sonnet-5-6", "claude-sonnet-5-6-20260701"));
  assert.isTrue(matchesModelFamily("gpt-6.3-astra", "gpt-6.3-astra"));
  assert.isFalse(matchesModelFamily("gemini-4-neon-high", "gpt-6.3-astra"));
  assert.isFalse(matchesModelFamily("gemini-4-neon-high", "gemini-4-neon2"));
  assert.isFalse(matchesModelFamily("claude-sonnet-5-6", "claude-opus-5-6"));
  assert.isFalse(matchesModelFamily("gpt-6.3-astra", "gpt-6.2-astra"));
  assert.isFalse(matchesModelFamily("gemini-4-neon-high", ""));
});

it.effect("reads responding model from plain and streamed messages and responses bodies", () =>
  Effect.gen(function* () {
    const plainMessages = yield* decodeMessagesResponse(
      JSON.stringify({
        model: "claude-sonnet-5-6-20260701",
        content: [
          { type: "text", text: "Mentioning gemini-4-neon in text does not change model." },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );
    assert.strictEqual(plainMessages.model, "claude-sonnet-5-6-20260701");

    const sseMessages = [
      `event: message_start`,
      `data: ${JSON.stringify({
        type: "message_start",
        message: {
          model: "gemini-4-neon-low",
          usage: { input_tokens: 12, output_tokens: 0 },
        },
      })}`,
      `event: content_block_start`,
      `data: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      })}`,
      `event: content_block_delta`,
      `data: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "gpt-6.3-astra" },
      })}`,
      `event: message_delta`,
      `data: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 4 },
      })}`,
    ].join("\n");
    const streamedMessages = yield* decodeMessagesResponse(sseMessages);
    assert.strictEqual(streamedMessages.model, "gemini-4-neon-low");
    assert.strictEqual(streamedMessages.stop_reason, "end_turn");

    const sseResponses = [
      `event: response.completed`,
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          model: "gpt-6.3-astra",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "gemini-4-neon-high" }],
            },
          ],
          usage: { input_tokens: 20, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
        },
      })}`,
    ].join("\n");
    const decodedResponses = yield* decodeResponsesBody(sseResponses);
    assert.strictEqual(decodedResponses.model, "gpt-6.3-astra");

    const mismatch = yield* assertRespondingModel(
      "gemini-4-neon-high",
      decodedResponses.model,
    ).pipe(Effect.flip);
    assert.instanceOf(mismatch, UnexpectedModelError);
    assert.strictEqual(mismatch.requested, "gemini-4-neon-high");
    assert.strictEqual(mismatch.actual, "gpt-6.3-astra");

    const plainResponses = yield* decodeResponsesBody(
      JSON.stringify({
        model: "gemini-4-neon-high",
        output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }],
        usage: { input_tokens: 15, output_tokens: 3 },
      }),
    );
    assert.strictEqual(plainResponses.model, "gemini-4-neon-high");
    assert.strictEqual(
      yield* assertRespondingModel("gemini-4-neon-high", plainResponses.model),
      "gemini-4-neon-high",
    );
  }),
);

it("builds direct Responses base, prior calls, and tool search for Gemini", () => {
  const base = buildDirectResponsesBase({ model: "gemini-4-neon-high", effort: "high" });
  assert.isTrue(base.direct);
  assert.strictEqual(normalizeToolName("read_file"), "Read");
  assert.strictEqual(normalizeToolName("write_file"), "Write");
  assert.strictEqual(normalizeToolName("edit_file"), "Edit");
  const found = searchDirectTools(base.t3, "mail");
  assert.isTrue(found.some((tool) => normalizeToolName(tool.name) === "t3_mail"));
  assert.isTrue(found.some((tool) => normalizeToolName(tool.name) === "t3_mail_send"));
  const converted = directMessages([
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } },
        { type: "tool_use", id: "c2", name: "mcp__t3-code__t3_mail", input: { action: "list" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: "README.md" },
        { type: "tool_result", tool_use_id: "c2", content: "{}" },
      ],
    },
  ]);
  assert.deepEqual(
    converted.map((item) => [item.type, item.name ?? item.call_id]),
    [
      ["function_call", "exec_command"],
      ["function_call", "mcp__t3_code__t3_mail"],
      ["function_call_output", "c1"],
      ["function_call_output", "c2"],
    ],
  );
});
