import {
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  draftModelPickRunsOnThread,
  newThreadPick,
  type ProviderInstances,
} from "./namedProviderInstance.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const shared = ProviderInstanceId.make("claude");
const mine = ProviderInstanceId.make("claude_mine");
const projectId = ProjectId.make("project");

const provider = (instanceId: ProviderInstanceId): ServerProvider => ({
  instanceId,
  driver: claude,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "haiku", name: "Haiku", isCustom: false, capabilities: {} }],
  slashCommands: [],
  skills: [],
});

const instances = (named: Partial<ProviderInstanceConfig> = {}): ProviderInstances => ({
  settings: {
    providerInstances: {
      [shared]: { driver: claude, userInstanceId: mine },
      [mine]: { driver: claude, ...named },
    },
    projectSettingsOverrides: {},
  },
  providers: [provider(shared), provider(mine)],
});

const pick = (instanceId: ProviderInstanceId, model = "haiku"): ModelSelection => ({
  instanceId,
  model,
});

type Thread = Parameters<typeof draftModelPickRunsOnThread>[1];

const thread = (changes: Partial<OrchestrationV2ThreadShell> = {}): Thread => ({
  createdBy: "user",
  lineage: {
    rootThreadId: ThreadId.make("thread"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  projectId,
  modelSelection: pick(mine),
  ...changes,
});

describe("draftModelPickRunsOnThread", () => {
  it("matches a pick whose messages run on the thread's instance", () => {
    expect(draftModelPickRunsOnThread(pick(shared), thread(), instances())).toBe(true);
    expect(draftModelPickRunsOnThread(pick(mine), thread(), instances())).toBe(true);
  });

  it("matches a pick the thread runs as it is", () => {
    const onShared = thread({ modelSelection: pick(shared) });
    expect(draftModelPickRunsOnThread(pick(shared), onShared, instances())).toBe(true);
  });

  it.each([
    { name: "another model", picked: pick(shared, "sonnet"), in: thread(), on: instances() },
    {
      name: "a thread an agent made",
      picked: pick(shared),
      in: thread({ createdBy: "agent" }),
      on: instances(),
    },
    {
      name: "a named instance that is off",
      picked: pick(shared),
      in: thread(),
      on: instances({ enabled: false }),
    },
    { name: "a server that isn't known yet", picked: pick(shared), in: thread(), on: null },
  ])("keeps the pick for $name", ({ picked, in: target, on }) => {
    expect(draftModelPickRunsOnThread(picked, target, on)).toBe(false);
  });
});

describe("newThreadPick", () => {
  const codex = ProviderDriverKind.make("codex");
  const cursor = ProviderDriverKind.make("cursor");
  const standardCursor = ProviderInstanceId.make("cursor");
  const standardClaude = ProviderInstanceId.make("claudeAgent");
  const standardCodex = ProviderInstanceId.make("codex");
  const claudeMine = ProviderInstanceId.make("claude-mine");
  const options = [{ id: "effort", value: "xhigh" }];
  const standards = [
    { ...provider(standardCodex), driver: codex },
    { ...provider(standardClaude), models: provider(shared).models },
  ];
  const server = (
    providers: ReadonlyArray<ServerProvider> = standards,
    providerInstances: ProviderInstances["settings"]["providerInstances"] = {},
  ): ProviderInstances => ({
    settings: { providerInstances, projectSettingsOverrides: {} },
    providers,
  });
  const pickOf = (
    selection: ModelSelection,
    instances: ProviderInstances = server(),
    project: ProjectId | null = projectId,
  ) => newThreadPick({ ...instances, projectId: project, selection });

  it.each([
    ["claude-mine", standardClaude],
    ["claude_work", standardClaude],
    ["claudeAgent_work", standardClaude],
    ["codex-spare", standardCodex],
    ["codex_personal", standardCodex],
  ])("takes the provider's standard instance for the removed %s", (removed, standard) => {
    expect(pickOf({ ...pick(ProviderInstanceId.make(removed)), options })).toEqual({
      instanceId: standard,
      model: "haiku",
      options,
    });
  });

  it("takes it when its last check failed, as a pick of it would", () => {
    const failed = server([{ ...provider(standardClaude), status: "error" }]);
    expect(pickOf(pick(claudeMine), failed).instanceId).toBe(standardClaude);
  });

  it("takes it for an instance that is switched off, whatever its name", () => {
    const work = ProviderInstanceId.make("work");
    const off = server([...standards, { ...provider(work), enabled: false }], {
      [work]: { driver: claude, enabled: false },
    });
    expect(pickOf(pick(work), off).instanceId).toBe(standardClaude);
  });

  it("takes it where only the project switched the instance off", () => {
    const instances = server([...standards, provider(claudeMine)], {
      [claudeMine]: { driver: claude },
    });
    const forProject = {
      ...instances,
      settings: {
        ...instances.settings,
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [claudeMine]: { enabled: false } } },
        },
      },
    };
    expect(pickOf(pick(claudeMine), forProject).instanceId).toBe(standardClaude);
    expect(pickOf(pick(claudeMine), forProject, null).instanceId).toBe(claudeMine);
  });

  const removed = pick(claudeMine);
  it.each<readonly [string, ModelSelection, ProviderInstances]>([
    [
      "the instance is there",
      removed,
      server([...standards, provider(claudeMine)], { [claudeMine]: { driver: claude } }),
    ],
    [
      "the instance is there and can't run",
      removed,
      server([...standards, { ...provider(claudeMine), auth: { status: "unauthenticated" } }], {
        [claudeMine]: { driver: claude },
      }),
    ],
    [
      "the server hasn't reported the instance yet",
      removed,
      server(standards, { [claudeMine]: { driver: claude } }),
    ],
    ["the server has reported nothing yet", removed, server([])],
    ["the provider doesn't offer the model", pick(claudeMine, "opus"), server()],
    ["the provider has no standard instance", removed, server([provider(shared)])],
    ["the name tells no provider", pick(ProviderInstanceId.make("work")), server()],
    [
      "the name only starts like a provider",
      pick(ProviderInstanceId.make("codexlike-one")),
      server(),
    ],
    ...["claude-cursor", "cursor-claude"].map(
      (name) =>
        [
          `the name ${name} tells two providers`,
          pick(ProviderInstanceId.make(name)),
          server([...standards, { ...provider(standardCursor), driver: cursor }]),
        ] as const,
    ),
    [
      "the standard instance is signed out",
      removed,
      server([{ ...provider(standardClaude), auth: { status: "unauthenticated" } }]),
    ],
    [
      "the standard instance isn't installed",
      removed,
      server([{ ...provider(standardClaude), installed: false }]),
    ],
    [
      "the standard instance is switched off",
      removed,
      server([{ ...provider(standardClaude), enabled: false }], {
        [standardClaude]: { driver: claude, enabled: false },
      }),
    ],
    [
      "the standard instance itself is what was picked",
      pick(standardClaude),
      server([{ ...provider(standardClaude), enabled: false }], {
        [standardClaude]: { driver: claude, enabled: false },
      }),
    ],
  ])("leaves the pick alone when %s", (_, selection, instances) => {
    expect(pickOf(selection, instances)).toBe(selection);
  });
});
