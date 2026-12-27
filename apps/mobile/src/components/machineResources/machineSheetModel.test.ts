import type { MachineProcessRow } from "@t3tools/client-runtime/state/machineProcessFrames";
import { ClaimId, type ProcessOwner, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import {
  bucketRulesText,
  machineGroup,
  machineThreads,
  orderMachines,
  topConsumer,
} from "./machineSheetModel";

const threadId = ThreadId.make("thread-a");
const row = (name: string, cpu: number, owner?: ProcessOwner): MachineProcessRow => ({
  key: cpu,
  pid: cpu + 1,
  ppid: 1,
  startTimeMs: 0,
  name,
  user: "",
  command: name,
  cpu,
  rss: 1,
  ...(owner ? { owner } : {}),
});

describe("machineThreads", () => {
  it("lists threads at work, load-paused ones last, and leaves idle ones out", () => {
    const shell = (id: string, overrides: Parameters<typeof makeRawThreadShell>[0]) =>
      makeRawThreadShell({ id: ThreadId.make(id), ...overrides });
    const threads = machineThreads([
      shell("paused", {
        status: "idle",
        pause: {
          cutRunId: null,
          causes: [
            {
              type: "load",
              id: "episode:1",
              at: "2026-11-08T10:00:00.000Z",
              reason: { rule: "load", value: 4, threshold: 3, shareOfLoad: 0.5 },
              containersPaused: [],
            },
          ],
        },
      }),
      shell("idle", { status: "idle" }),
      shell("queued", { status: "queued" }),
      shell("running", { status: "running" }),
      shell("routing", {
        status: "running",
        fired: {
          messageId: MessageId.make("note"),
          firedAt: "2026-11-08T10:00:00.000Z",
          deliveries: [],
        },
      }),
    ]);
    expect(threads.map(({ id, state }) => [id, state])).toEqual([
      ["queued", "queued"],
      ["running", "working"],
      ["paused", "paused"],
    ]);
  });
});

describe("orderMachines", () => {
  it("puts stressed first, then last seen stressed, then by load, and ignores load noise", () => {
    const view = { verdict: "ok", unreachable: false, lastSeen: null, reason: null } as const;
    const gone = { ...view, verdict: "unknown", unreachable: true } as const;
    const machine = (
      id: string,
      state: Parameters<typeof machineGroup>[0],
      load: number | null,
    ) => ({
      machine: { id, group: machineGroup(state) },
      load,
    });
    const ordered = orderMachines([
      machine("never seen", gone, null),
      machine("calm", view, 0.51),
      machine("calm too", view, 0.54),
      machine("busy", view, 2),
      machine("lost", { ...gone, lastSeen: { verdict: "stressed", ageMs: 1 } }, null),
      machine("hot", { ...view, verdict: "stressed" }, 9),
    ]);
    expect(ordered.map(({ id }) => id)).toEqual([
      "hot",
      "lost",
      "busy",
      "calm",
      "calm too",
      "never seen",
    ]);
  });
});

describe("topConsumer", () => {
  it("sums a thread's own and claimed processes as a floor", () => {
    expect(
      topConsumer([
        row("chrome", 90),
        row("vitest", 60, { type: "thread", threadId }),
        row("cargo", 50, { type: "claimed", threadId, claimId: ClaimId.make("claim") }),
      ]),
    ).toEqual({ type: "thread", threadId, percent: "≥110%" });
  });

  it("names the busiest process where no thread owns one", () => {
    expect(topConsumer([row("node", 40), row("node", 30), row("chrome", 60)])).toEqual({
      type: "process",
      name: "node ×2",
      percent: "70%",
    });
    expect(topConsumer([])).toBeNull();
  });
});

describe("bucketRulesText", () => {
  it("writes each kind of rule, naming a thread it knows", () => {
    expect(
      bucketRulesText(
        [
          { field: "exe", op: "equals", value: "cargo" },
          { field: "container", op: "glob", value: "pod-*" },
          { field: "thread", threadId },
          { field: "pid", pid: 42, startTimeMs: 0 },
        ],
        () => "Rebuild index",
      ),
    ).toBe("exe = cargo or container matches pod-* or thread Rebuild index or PID 42");
  });
});
