import {
  COMPUTE_MACHINE,
  ComputeAdapterId,
  type ComputeBinding,
  type ComputeBindingStatus,
  type ComputeEligibility,
  type ComputeSwitchProblem,
  type ComputeInventory,
  type ComputeThreadStart,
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
  computeChoiceRows,
  computeMoveAnswer,
  computeMoveChoice,
  computeMoveState,
} from "./computeChoice.ts";
import {
  computeActivityLabel,
  computeMostCost,
  computeNextLabel,
  computePlace,
  scheduledTaskPlace,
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

it("prices only the first hours of a sandbox that runs on while it is in use", () => {
  const choice = { maxCostMicros: 400_000, ttlSeconds: 4 * 3600 };
  expect(computeMostCost(choice, mSource)).toBe("Up to $0.40 for 4 hours");
  expect(computeMostCost({ ...choice, runsOn: true }, mSource)).toBe(
    "Up to $0.40 for the first 4 hours, more while in use",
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

it("moves a thread to a new sandbox from the server's offer alone", () => {
  const offer = {
    default: "machine",
    choices: [
      {
        adapterId: ComputeAdapterId.make("boat:here"),
        provider: "boat",
        name: "Boat",
        maxCostMicros: 277_779,
        ttlSeconds: 10_000,
        size: { cpuMillicores: 2000, memoryBytes: 4 * GiB },
      },
    ],
  } as const;
  const binding = { threadId: "thread", revision: 1, state: "bound" } as unknown as ComputeBinding;
  const choose = (start: ComputeThreadStart) =>
    computeMoveChoice(
      binding,
      { connection: "ready" },
      start,
      { chosen: undefined, gone: false },
      { picked: null, accepted: false, wanted: { size: "standard", isTask: false } },
    );
  const { fresh, move } = choose(offer);
  expect(move?.to).toEqual({ kind: "new", adapterId: "boat:here" });
  expect(computeChoiceRows(fresh, [], () => "host", mSource)[0]?.detail).toBe(
    "$0.10 an hour · 2 CPU · 4 GB · Boat",
  );
  expect(choose({ ...offer, problem: { reason: "limits_ended" } })).toMatchObject({
    fresh: [],
    move: null,
  });
});

it("asks again what a move may lose once the sandbox's state or its last save is another", () => {
  const save = (snapshotDigest: string) => ({ snapshotDigest }) as ComputeBinding;
  const state = computeMoveState(save("a"), { connection: "unreachable" });
  const choice = { chosen: {} as ComputeEligibility, gone: false, picked: "target" };
  const answer = (now: string) => computeMoveAnswer(now, { state, accepted: true }, choice);
  expect(answer(state)).toMatchObject({ accepted: true, picked: "target", choice });
  for (const now of [
    computeMoveState(save("b"), { connection: "unreachable" }),
    computeMoveState(save("a"), { connection: "stopped" }),
  ])
    expect(answer(now)).toMatchObject({
      accepted: false,
      picked: "",
      choice: { chosen: undefined },
    });
  // A save while the sandbox answers, or a short reconnect, changes nothing that is asked.
  expect(computeMoveState(save("a"), { connection: "connecting" })).toBe(
    computeMoveState(save("b"), {}),
  );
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

it("goes on in a running sandbox before a new one, and gives up unsaved work only when told", () => {
  const adapter = { enabled: true, capabilities: ["create"] };
  const inventory = {
    adapters: [
      { ...adapter, adapterId: "cheap" },
      { ...adapter, adapterId: "own" },
    ],
    budget: {
      policy: {
        createWithoutAsking: ["cheap", "own"],
        rates: [
          { adapterId: "cheap", product: "small", hourlyMicros: 1 },
          { adapterId: "own", product: "small", hourlyMicros: 2 },
        ],
      },
    },
  } as unknown as ComputeInventory;
  const binding = { state: "bound", revision: 3, snapshotDigest: "saved" } as ComputeBinding;
  const target = { targetId: "running", generation: 1 };
  const chosen = { target } as ComputeEligibility;
  const choose = (
    status: Parameters<typeof computeMoveChoice>[1],
    running: ComputeEligibility | undefined,
    picked: string | null = null,
    accepted = false,
  ) =>
    computeMoveChoice(
      binding,
      status,
      inventory,
      { chosen: running, gone: false },
      { picked, accepted, wanted: { size: "standard", isTask: false } },
    );
  const own = { pickedAdapterId: ComputeAdapterId.make("own") };
  const ready = { ...own, connection: "ready" } as const;
  expect(choose(ready, chosen).move?.to).toEqual({ kind: "sandbox", target });
  expect(choose(ready, undefined).move?.to).toEqual({ kind: "new", adapterId: "own" });
  expect(choose({ connection: "ready" }, undefined).move?.to).toEqual({
    kind: "new",
    adapterId: "cheap",
  });
  expect(choose(ready, undefined, "new:cheap").move?.to).toMatchObject({ adapterId: "cheap" });
  const nothing = { move: null, replace: null };
  expect(choose({ ...own, connection: "connecting" }, chosen, null, true)).toMatchObject(nothing);
  const ended = { ...own, connection: "stopped" } as const;
  expect(choose(ended, chosen)).toMatchObject(nothing);
  expect(choose(ended, chosen, null, true)).toMatchObject({ move: null, replace: { target } });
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

it("says before a switch what becomes of the sandbox's files", () => {
  const cost = (status: Parameters<typeof computeSwitchCost>[0]) =>
    computeSwitchCost(status, "Workshop", String, mSource);
  expect(cost({ connection: "ready", changedSinceSave: true })).toBe(
    "The next message runs on Workshop. The sandbox is saved for when the thread goes back.",
  );
  // It stays in a sandbox that can't be saved.
  expect(cost({ connection: "unreachable", savedAtMs: 7 })).toBe(
    "The thread can switch once the sandbox answers. Its files are saved up to 7, later changes aren’t.",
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
  const first = (problem?: ComputeSwitchProblem) =>
    computeSwitchNote(
      {
        binding: null,
        switching: {
          clientRequestId: "asked",
          requestedAtMs: 0,
          to: "sandbox",
          ...(problem && { problem }),
        },
      },
      "Workshop",
      String,
      mSource,
    );
  expect(first()?.title).toBe("Works in a sandbox from the next message");
  expect(first({ reason: "other", atMs: 0, start: { reason: "limits_ended" } })).toMatchObject({
    kind: "failed",
    title: "The thread didn’t go to a sandbox",
    detail: expect.stringMatching(/ · Works on Workshop$/),
  });
  // A sandbox that got other files leaves the saved ones for later.
  const binding = { state: "bound" } as ComputeBinding;
  expect(noteOf({ binding })).toBeNull();
});
