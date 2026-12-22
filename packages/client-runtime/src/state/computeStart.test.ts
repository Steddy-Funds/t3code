import {
  ComputeAdapterId,
  type ComputeBinding,
  type ComputeBindingStatus,
  type ComputeInventory,
  type ComputeMove,
  type ComputeStartProblem,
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
  computeMoveNote,
  computeNextLabel,
  computePlace,
  scheduledTaskPlace,
  computeSandboxesLeft,
  computeSwitchCost,
  computeSwitchNote,
  newSandboxes,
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

it("never drops a picked provider, also where no sandbox can start", () => {
  const blocked = { default: "machine", problem: { reason: "emptying" } } as const;
  expect(computePlace(blocked, "sandbox", false, true)).toBe("sandbox");
  expect(computePlace(blocked, "sandbox", true, true)).toBe("machine");
});

it("names the next sandbox where it costs money or a person can choose another", () => {
  const choice = (maxCostMicros: number) => ({
    adapterId: ComputeAdapterId.make("sbx:here"),
    provider: "sbx" as const,
    name: "Docker Sandboxes",
    maxCostMicros,
    ttlSeconds: 3600,
  });
  const status = {
    threadId: ThreadId.make("thread"),
    revision: 1,
    binding: null,
    continues: true,
    next: choice(0),
  };
  expect(computeNextLabel(status, mSource)).toBeNull();
  expect(computeNextLabel({ ...status, otherChoices: [choice(1)] }, mSource)).toBe(
    "Next sandbox: Docker Sandboxes",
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

it("prices a new sandbox by the size its thread gets, not by the cheapest one", () => {
  const inventory = {
    adapters: [{ adapterId: "boat", enabled: true, capabilities: ["create"] }],
    budget: {
      policy: {
        createWithoutAsking: ["boat"],
        rates: [
          { adapterId: "boat", product: "large", hourlyMicros: 4 },
          { adapterId: "boat", product: "small", hourlyMicros: 1 },
        ],
      },
    },
    sizes: [
      { adapterId: "boat", product: "small", cpuMillicores: 2000, memoryBytes: 4 * GiB },
      { adapterId: "boat", product: "large", cpuMillicores: 8000, memoryBytes: 16 * GiB },
    ],
  } as unknown as ComputeInventory;
  const { sizes: _, ...older } = inventory;
  const thread = { size: "medium", isTask: false } as const;
  expect(newSandboxes(inventory, thread)).toMatchObject([
    { hourlyMicros: 4, size: { cpuMillicores: 8000 } },
  ]);
  expect(newSandboxes(inventory, { ...thread, size: "standard" })).toMatchObject([
    { hourlyMicros: 1, size: { cpuMillicores: 2000 } },
  ]);
  // It doesn't say how large its products are.
  expect(newSandboxes(older, { ...thread, size: "standard" })[0]).not.toHaveProperty("size");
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

it("counts how long a sandbox is idle in whole minutes", () => {
  const idle = (ms: number) => computeActivityLabel({ idleSinceMs: 1 }, 1 + ms, mSource);
  expect(idle(59_000)).toBe("Idle");
  expect(idle(60_000)).toBe("Idle 1 min");
});

it("says before a switch what an ended sandbox takes with it", () => {
  const cost = (status: Parameters<typeof computeSwitchCost>[0]) =>
    computeSwitchCost(status, "Workshop", String, mSource);
  expect(cost({ connection: "ready", changedSinceSave: true })).toBe(
    "The next message runs on Workshop. The sandbox is saved for when the thread goes back.",
  );
  expect(cost({ connection: "stopped", changedSinceSave: true })).toBe(
    "The next message runs on Workshop. Its sandbox ended before anything was saved, so its files are lost.",
  );
});

it("says that a thread works on the machine only while it does", () => {
  const onMachine = { name: "Workshop", sinceMs: 0, uncommitted: 1, withheldCount: 2 };
  const noteOf = (status: Pick<ComputeBindingStatus, "binding" | "switching">) =>
    computeSwitchNote({ ...status, onMachine }, "Workshop", String, mSource);
  expect(noteOf({ binding: null })).toMatchObject({
    title: "Works on Workshop",
    detail:
      "Not in a sandbox. 1 uncommitted file is back when it returns. 2 files with credentials were not saved.",
  });
  const held = { reason: "children", atMs: 0, children: ["Parser tests", "Docs"] } as const;
  const switching = { clientRequestId: "asked", requestedAtMs: 0, problem: held };
  expect(noteOf({ binding: null, switching: { ...switching, to: "sandbox" } })).toMatchObject({
    kind: "failed",
    title: "The thread didn’t go back to a sandbox",
    detail:
      "Still at work in the same files: Parser tests, Docs. What they change after the switch doesn’t come along.",
  });
  const lost = { ...onMachine, uncommitted: 0, withheldCount: 0, savedAtMs: 7, lost: {} };
  expect(
    computeSwitchNote(
      { binding: null, onMachine: lost, oneWay: true },
      "Workshop",
      (at) => `time ${at}`,
      mSource,
    )?.detail,
  ).toBe(
    "Not in a sandbox. Its sandbox ended and is saved up to time 7. Later changes are lost. It can go back to a sandbox once Create without asking is on.",
  );
  // A sandbox that got other files leaves the saved ones for later.
  const binding = { state: "bound" } as ComputeBinding;
  expect(noteOf({ binding })).toBeNull();
});

it("says why T3 Code moves a thread, what stayed behind, and why it could not", () => {
  const binding = { state: "bound" } as ComputeBinding;
  const move = {
    clientRequestId: "move",
    to: { kind: "new", adapterId: ComputeAdapterId.make("boat") },
    requestedAtMs: 1,
    stage: "creating",
    why: "ends",
  } as const;
  const note = (status: Partial<ComputeBindingStatus>) => {
    const { title, detail } = computeMoveNote(
      { binding, expiresAtMs: 5, ...status },
      "Laptop",
      () => "21:40",
      mSource,
    )!;
    return `${title} | ${detail}`;
  };
  const failed = (problem: ComputeStartProblem, more: Partial<ComputeMove> = {}) =>
    note({ move: { ...move, ...more, problem } });
  const ignored = { count: 5, names: ["node_modules/", ".env", "dist/", "out/"] };
  expect([
    note({ move }),
    note({ move: { ...move, why: "emptying" } }),
    note({ continued: { atMs: 1, planned: true, why: "ends", ignored } }),
    note({ continued: { atMs: 1, planned: true } }),
    failed({ reason: "signed_out" }),
    failed({ reason: "copy" }, { withheld: [".env"] }),
    failed({ reason: "copy" }, { unsaved: "refs" }),
  ]).toMatchInlineSnapshot(`
    [
      "Moving to another sandbox | This one ends at 21:40.",
      "Moving to another sandbox | The provider of this one is being emptied.",
      "Moved to another sandbox | The last one was about to end. Its files came along. Commands and terminals in the old one ended. Files Git ignores were left behind: node_modules, .env, dist and 2 more.",
      "Moved to another sandbox | Its files came along. Commands and terminals in the old one ended.",
      "T3 Code found no other sandbox | The sandbox provider is signed out · Sign in to The sandbox provider on Laptop. This one ends at 21:40. The files are saved, and a message after that goes on from them.",
      "T3 Code can’t move this thread to another sandbox | This one ends at 21:40. It would leave behind .env.",
      "T3 Code can’t move this thread to another sandbox | This one ends at 21:40. Its other branches and stashes don’t all fit in a snapshot.",
    ]
  `);
});
