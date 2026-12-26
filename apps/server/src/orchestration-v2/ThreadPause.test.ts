import { type OrchestrationV2ThreadPause, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  addCause,
  afterStop,
  afterUserMessage,
  containersToUnpause,
  dropCause,
  mayGoOn,
  mayStart,
  mayStartQueued,
  pausedByBudget,
  startRefusal,
} from "./ThreadPause.ts";

const AT = "2026-12-01T10:00:00.000Z";
const load = {
  type: "load" as const,
  id: "load:1",
  at: AT,
  reason: { rule: "loadPerCore", value: 4, threshold: 3, shareOfLoad: 0.8 },
  containersPaused: [{ id: "container:busy" }],
};
const ownBudget = { type: "budget" as const, id: "budget:own", at: AT };
const parentBudget = { type: "budget" as const, id: "budget:parent", at: AT };
const CAUSES = [load, ownBudget, parentBudget];

const cutRun = RunId.make("run:cut");
const heldRun = RunId.make("run:held");

const permutations = <A>(values: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  values.length === 0
    ? [[]]
    : values.flatMap((value, index) =>
        permutations(values.toSpliced(index, 1)).map((rest) => [value, ...rest]),
      );
const orders = permutations(CAUSES);
const names = (causes: ReadonlyArray<(typeof CAUSES)[number]>) => causes.map(({ id }) => id);

const pausedBy = (causes: ReadonlyArray<(typeof CAUSES)[number]>): OrchestrationV2ThreadPause =>
  causes.reduce<OrchestrationV2ThreadPause | null>(
    (pause, cause, index) =>
      addCause(pause, {
        cause,
        cut: index === 0 ? { runId: cutRun, onlyBackgroundWork: false } : undefined,
        heldRunIds: [heldRun],
      }),
    null,
  )!;

const person = { createdBy: "user", creationSource: "web" } as const;
const agent = { createdBy: "agent", creationSource: "mcp" } as const;
const schedule = { ...person, scheduledTaskId: "scheduled-task:1" as never };

describe("causes", () => {
  it.each(orders.flatMap((added) => orders.map((dropped) => [added, dropped] as const)))(
    "ends with the last cause, whatever the order",
    (added, dropped) => {
      let pause: OrchestrationV2ThreadPause | null = pausedBy(added);
      const unpaused: Array<{ id: string }> = [];
      for (const [index, cause] of dropped.entries()) {
        expect(names(pause!.causes as typeof CAUSES).toSorted()).toEqual(
          names(dropped.slice(index)).toSorted(),
        );
        expect(pause).toMatchObject({ cutRunId: cutRun, staysHeldRunIds: [heldRun] });
        expect(mayStart({ pause }, agent)).toBe(false);
        const after = dropCause(pause!, cause.id);
        const containers = containersToUnpause(pause!, after);
        expect(containers).toEqual(cause.type === "load" ? load.containersPaused : []);
        unpaused.push(...containers);
        pause = after;
      }
      expect(pause).toBeNull();
      expect(unpaused).toEqual(load.containersPaused);
      expect(mayStart({ pause }, agent)).toBe(true);
    },
  );

  it("keeps the run an earlier cause cut until another one is cut", () => {
    const nextRun = RunId.make("run:next");
    const background = addCause(null, {
      cause: ownBudget,
      cut: { runId: cutRun, onlyBackgroundWork: true },
      heldRunIds: [],
    });
    expect(background).toMatchObject({ cutRunId: cutRun, cutOnlyBackgroundWork: true });
    expect(addCause(background, { cause: load, heldRunIds: [] })).toMatchObject({
      cutRunId: cutRun,
      cutOnlyBackgroundWork: true,
    });
    const recut = addCause(background, {
      cause: load,
      cut: { runId: nextRun, onlyBackgroundWork: false },
      heldRunIds: [],
    });
    expect(recut.cutRunId).toBe(nextRun);
    expect(recut.cutOnlyBackgroundWork).toBeUndefined();
  });
});

describe("what an agent reads", () => {
  const pastDue = { ...parentBudget, stoppedAtDueDate: true as const };
  it.each([
    [[ownBudget], "a budget is used up", "when the budget is raised"],
    [[pastDue], "a due date has passed", "when the due date is moved"],
    [
      [ownBudget, pastDue],
      "a budget is used up and a due date has passed",
      "when the budget is raised and the due date is moved",
    ],
    [[load], "this machine is under load", "by itself when the load is gone"],
  ])("says why, and what it goes on with (%#)", (causes, why, goesOn) => {
    const text = startRefusal({ cutRunId: null, causes });
    expect(text).toContain(`paused because ${why}, so`);
    expect(text).toContain(`It goes on ${goesOn}.`);
  });

  const budget = { id: ownBudget.id };
  const ownPastDue = { ...ownBudget, stoppedAtDueDate: true as const };
  it.each([
    [budget, [ownBudget], "its budget is used up", "the budget is raised"],
    [budget, [ownPastDue], "its due date has passed", "the due date is moved"],
    [null, [parentBudget], "a budget above it is used up", "the budget is raised"],
    [budget, [pastDue], "a due date above it has passed", "the due date is moved"],
    [
      budget,
      [load, pastDue, ownBudget],
      "its budget is used up and a due date above it has passed and this machine is under load",
      "the budget is raised and the due date is moved and the load is gone",
    ],
  ])("says of a stopped thread which budget stopped it (%#)", (own, causes, why, needs) => {
    const thread = { budget: own, pause: { cutRunId: cutRun, causes } };
    expect(pausedByBudget(thread, [{ id: cutRun, status: "interrupted" }])).toBe(
      `It is paused because ${why}. It hasn't failed and keeps its work. It goes on when ${needs}, so don't start a new thread for the same piece.`,
    );
    expect(pausedByBudget(thread, [])).toBe(
      `It is paused because ${why}. It starts no new work until ${needs}.`,
    );
  });

  const held = { id: heldRun, status: "queued" as const, queueHeld: true };
  it.each([
    ["the cut run failed", { cutRunId: cutRun }, { id: cutRun, status: "failed" as const }, false],
    [
      "the cut run finished",
      { cutRunId: cutRun },
      { id: cutRun, status: "completed" as const },
      false,
    ],
    [
      "only background work was cut",
      { cutRunId: cutRun, cutOnlyBackgroundWork: true as const },
      { id: cutRun, status: "completed" as const },
      true,
    ],
    ["a message waits for the budget", { cutRunId: null }, held, true],
    ["a message was held before", { cutRunId: null, staysHeldRunIds: [heldRun] }, held, false],
  ])("promises to go on only when it will: %s", (_name, pause, run, goesOn) => {
    const text = pausedByBudget({ pause: { ...pause, causes: [ownBudget] } }, [run]);
    expect(text?.includes("It goes on when")).toBe(goesOn);
  });

  it("names no budget when only load has a thread paused", () => {
    expect(pausedByBudget({ pause: { cutRunId: cutRun, causes: [load] } }, [])).toBeUndefined();
    expect(pausedByBudget({ pause: null }, [])).toBeUndefined();
  });
});

describe("what ends or outlasts a pause", () => {
  it.each([
    [[load], null, null],
    [[ownBudget], [ownBudget], [ownBudget]],
    [[load, ownBudget], [ownBudget], [ownBudget]],
    [
      [ownBudget, parentBudget],
      [ownBudget, parentBudget],
      [ownBudget, parentBudget],
    ],
  ] as const)("%#: a user's message and a Stop", (causes, message, stop) => {
    const pause = pausedBy(causes);
    expect(afterUserMessage(pause)?.causes ?? null).toEqual(message);
    expect(afterStop(pause, [heldRun])?.causes ?? null).toEqual(stop);
  });

  it("owes the cut turn after a user's message, unless that message is its continuation", () => {
    const pause = pausedBy([ownBudget]);
    expect(afterUserMessage(pause)).toMatchObject({ cutRunId: cutRun, staysHeldRunIds: [] });
    expect(afterUserMessage(pause, cutRun)).toMatchObject({ cutRunId: null });
  });

  it("owes nothing after a Stop, whose queue stays held", () => {
    expect(afterStop(pausedBy([ownBudget]), [heldRun])).toEqual({
      cutRunId: null,
      staysHeldRunIds: [heldRun],
      causes: [ownBudget],
    });
  });
});

describe("what may start", () => {
  const run = (id: RunId, requestedAt: string) => ({
    id,
    requestedAt: DateTime.makeUnsafe(requestedAt),
  });
  const during = "2026-12-01T10:05:00.000Z";
  const before = "2026-12-01T09:55:00.000Z";

  it.each([
    ["not paused", null, true, true, true],
    ["load", pausedBy([load]), false, false, false],
    ["budget", pausedBy([ownBudget]), true, false, false],
    ["both", pausedBy([load, ownBudget]), false, false, false],
  ] as const)("%s", (_name, pause, user, fromAgent, fromSchedule) => {
    expect(mayStart({ pause }, person)).toBe(user);
    expect(mayStart({ pause }, agent)).toBe(fromAgent);
    expect(mayStart({ pause }, schedule)).toBe(fromSchedule);
    const queued = { restartContinuationOfRunId: undefined };
    expect(mayStartQueued({ pause }, queued, person)).toBe(user);
    expect(mayStartQueued({ pause }, queued, agent)).toBe(fromAgent);
    expect(mayStartQueued({ pause }, queued, undefined)).toBe(pause === null);
  });

  it("lets only the user's own turn during a budget pause go on after a restart", () => {
    const usersRun = run(RunId.make("run:user"), during);
    expect(mayGoOn({ pause: pausedBy([ownBudget]) }, usersRun)).toBe(true);
    expect(mayGoOn({ pause: pausedBy([load]) }, usersRun)).toBe(false);
    expect(mayGoOn({ pause: pausedBy([ownBudget]) }, run(cutRun, during))).toBe(false);
    expect(mayGoOn({ pause: pausedBy([ownBudget]) }, run(RunId.make("run:old"), before))).toBe(
      false,
    );
    expect(
      mayGoOn(
        { pause: pausedBy([ownBudget, { ...parentBudget, at: "2026-12-01T10:10:00.000Z" }]) },
        usersRun,
      ),
    ).toBe(false);
    expect(mayGoOn({ pause: null }, undefined)).toBe(true);
  });
});
