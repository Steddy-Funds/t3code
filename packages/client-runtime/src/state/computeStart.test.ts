import {
  COMPUTE_MACHINE,
  OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  recordedSandboxStart,
  resolveVisibleWorktreeSetup,
  sandboxStartRun,
} from "../worktreeSetup.ts";
import {
  computeActivityLabel,
  computePlace,
  scheduledTaskPlace,
  computeSandboxesLeft,
  sandboxStartCopy,
} from "./computeStart.ts";
import type { ThreadStructureTurnItem } from "./models.ts";

const GiB = 1024 ** 3;

it("starts a thread where it was told to, and on the machine when a sandbox is not possible", () => {
  const start = { default: "sandbox" } as const;
  expect(computePlace(start, undefined, false)).toBe("sandbox");
  expect(computePlace(start, "machine", false)).toBe("machine");
  expect(computePlace(start, "sandbox", true)).toBe("machine");
  expect(computePlace({ default: "machine" }, "sandbox", false)).toBe("sandbox");
  expect(computePlace({ ...start, problem: { reason: "agent" } }, "sandbox", false)).toBe(
    "machine",
  );
});

it("keeps a scheduled task in the sandbox chosen for it, also while none can start", () => {
  const blocked = { default: "sandbox", problem: { reason: "limits_ended" } } as const;
  expect(scheduledTaskPlace(blocked, "sandbox", false)).toBe("sandbox");
  expect(scheduledTaskPlace(null, "sandbox", false)).toBe("sandbox");
  expect(scheduledTaskPlace(blocked, undefined, false)).toBe("machine");
  expect(scheduledTaskPlace({ default: "sandbox" }, undefined, false)).toBe("sandbox");
  expect(scheduledTaskPlace({ default: "sandbox" }, "machine", false)).toBe("machine");
  expect(scheduledTaskPlace(null, "machine", false)).toBeUndefined();
});

it("counts the default sandboxes that fit by whichever runs out first", () => {
  const limit = { cpuMillicores: 8000, memoryBytes: 8 * GiB };
  expect(computeSandboxesLeft(limit, { cpuMillicores: 0, memoryBytes: 0 })).toBe(2);
  expect(computeSandboxesLeft(limit, { cpuMillicores: 7000, memoryBytes: 0 })).toBe(0);
  expect(computeSandboxesLeft(limit, { cpuMillicores: 9000, memoryBytes: 0 })).toBe(0);
});

const problem = { reason: "no_room" } as const;
const failure = Schema.decodeSync(OrchestrationV2ProviderFailure)({
  class: "unknown",
  message: "No room.",
  code: null,
  retryable: null,
  sandbox: { problem },
});

it("keeps the card of a sandbox start until its message runs somewhere", () => {
  const run = {
    id: RunId.make("run"),
    threadId: ThreadId.make("thread"),
    place: "sandbox",
    status: "preparing",
    startedAt: null,
    requestedAt: DateTime.makeUnsafe("2026-12-22T00:00:00.000Z"),
    completedAt: null,
    workspacePreparation: { type: "worktree", baseRef: "main" },
  } as unknown as OrchestrationV2Run;
  const items = [
    { runId: run.id, type: "error", failure },
  ] as unknown as readonly ThreadStructureTurnItem[];
  const card = (runs: readonly OrchestrationV2Run[]) =>
    resolveVisibleWorktreeSetup({
      live: null,
      recorded: recordedSandboxStart(runs, items),
      runs,
      userMessages: [],
    });
  expect(card([run])).toMatchObject({ phase: "running", baseRef: "main" });
  const failed = { ...run, status: "failed" as const };
  expect(card([failed])).toMatchObject({ phase: "failed", sandbox: { problem } });
  expect(sandboxStartRun([failed])).toBe(failed);
  const { place: _, ...onMachine } = { ...run, status: "running" as const };
  expect(card([onMachine])).toBeNull();
});

it("says what all sandboxes together may use when there is no room", () => {
  const size = (cpu: number, memory: number) => ({
    cpuMillicores: cpu * 1000,
    memoryBytes: memory * GiB,
    diskBytes: 0,
  });
  const quota = { asked: size(2, 4), inUse: size(2, 4), limit: size(2, 4), sandboxes: 1 };
  expect(
    sandboxStartCopy(
      {
        phase: "failed",
        baseRef: "main",
        error: null,
        sandbox: { problem: { reason: "no_room", quota } },
      },
      { machine: "my-server", agent: "Codex", runtimeMode: "full-access" },
      mSource,
    ),
  ).toMatchObject({
    title: "No room for another sandbox",
    line: "my-server allows 2 CPU and 4 GB for all sandboxes together.",
    fix: "limits",
    canRetry: true,
  });
});

it.each([
  ["signed_out", "A provider on Workshop is signed out"],
  ["not_running", "A provider on Workshop isn’t running"],
  ["needs_setting", "A provider on Workshop needs a setting"],
  ["spending_cap", "Spending limit reached"],
  ["not_lent", "Workshop lends nothing right now"],
] as const)(
  "sends nobody to this machine's settings for a linked one's problem: %s",
  (reason, title) => {
    const copy = sandboxStartCopy(
      {
        phase: "failed",
        baseRef: "main",
        error: null,
        sandbox: { provider: COMPUTE_MACHINE, adapterName: "Workshop", problem: { reason } },
      },
      { machine: "laptop", agent: "Codex", runtimeMode: "full-access" },
      mSource,
    );
    expect(copy).toMatchObject({ title, fix: null });
    expect(copy.line).not.toContain("laptop");
  },
);

it("counts how long a sandbox is idle in whole minutes", () => {
  const idle = (ms: number) => computeActivityLabel({ idleSinceMs: 1 }, 1 + ms, mSource);
  expect(idle(59_000)).toBe("Idle");
  expect(idle(60_000)).toBe("Idle 1 min");
});
