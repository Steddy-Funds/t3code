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

import { draftModelPickRunsOnThread, type ProviderInstances } from "./namedProviderInstance.ts";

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
