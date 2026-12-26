import {
  DEFAULT_PIN_TAGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type PinTagDefinition,
  RunId,
  RuntimeRequestId,
  ThreadBudgetId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  chipDefinition,
  createPinChipsAtom,
  nextPinSelection,
  type PinChip,
  type PinChipSettings,
  type PinTagCatalogs,
  resolvePinChips,
  resolvePinSelection,
  serverLastVisitedAt,
} from "./pinChips.ts";

const primary = EnvironmentId.make("environment-primary");
const other = EnvironmentId.make("environment-other");
const now = "2026-06-20T12:00:00.000Z";
const at = (iso: string) => DateTime.makeUnsafe(iso);

type Activity = "done" | "failed" | "working" | "question" | "fresh";

function shell(
  id: string,
  options: {
    readonly tags?: ReadonlyArray<string>;
    readonly activity?: Activity;
    readonly run?: string;
    readonly visited?: string | null;
    readonly environmentId?: EnvironmentId;
    readonly childRequest?: PendingSubagentRequest;
    readonly overrides?: Partial<OrchestrationV2ThreadShell>;
  } = {},
): EnvironmentThreadShell {
  const activity = options.activity ?? "failed";
  const runId = RunId.make(options.run ?? `run-${id}`);
  const visited = options.visited === undefined ? "2026-06-20T01:00:00.000Z" : options.visited;
  const byActivity: Record<Activity, Partial<OrchestrationV2ThreadShell>> = {
    fresh: {},
    done: {
      latestRunId: runId,
      status: "completed",
      latestRunCompletedAt: at("2026-06-20T02:00:00.000Z"),
    },
    failed: {
      latestRunId: runId,
      status: "failed",
      latestRunCompletedAt: at("2026-06-20T02:00:00.000Z"),
    },
    working: { latestRunId: runId, activeRunId: runId, status: "running" },
    question: {
      latestRunId: runId,
      activeRunId: runId,
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`request-${id}`),
        kind: "user_input",
        createdAt: at("2026-06-20T03:00:00.000Z"),
      },
    },
  };
  return presentThreadShell(
    options.environmentId ?? primary,
    {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      pinnedAt: at("2026-06-20T00:00:00.000Z"),
      tags: [...(options.tags ?? [])],
      lastVisitedAt: visited === null ? null : at(visited),
      ...byActivity[activity],
      ...options.overrides,
    },
    options.childRequest ?? null,
  );
}

const childApproval = (id: string, createdAt: string): PendingSubagentRequest => ({
  kind: "approval",
  id: RuntimeRequestId.make(id),
  createdAt,
});

const catalogs: PinTagCatalogs = new Map([[primary, DEFAULT_PIN_TAGS]]);
const resolve = (
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    catalogs?: PinTagCatalogs;
    hidden?: ReadonlySet<string>;
    backgroundedShelfEnabled?: boolean;
    lastVisitedAt?: (thread: EnvironmentThreadShell) => string | null;
    now?: string;
  } = {},
) =>
  resolvePinChips(threads, options.catalogs ?? catalogs, primary, {
    now: options.now ?? now,
    hiddenThreadKeys: options.hidden ?? new Set(),
    backgroundedShelfEnabled: options.backgroundedShelfEnabled ?? false,
    lastVisitedAt: options.lastVisitedAt ?? serverLastVisitedAt,
  });
const key = (id: string, environmentId: EnvironmentId = primary) => `${environmentId}:${id}`;
const slugs = (chips: ReadonlyArray<PinChip>) => chips.map((chip) => chip.slug);
const chipOf = (chips: ReadonlyArray<PinChip>, slug: string) =>
  chips.find((chip) => chip.slug === slug)!;
const snoozedOverrides = {
  snoozedUntil: at("2026-06-21T00:00:00.000Z"),
  snoozedAt: at("2026-06-20T04:00:00.000Z"),
};

describe("resolvePinChips", () => {
  it("makes a chip only for classes with members, in catalog order, keyed by environment", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:follow-up"] }),
      shell("b"),
      shell("c", { tags: ["pin:incident"] }),
    ]);
    expect(slugs(chips)).toEqual(["incident", "follow-up", "pin"]);
    expect(chipOf(chips, "follow-up").members).toEqual([key("a")]);
  });

  it("counts attention members only for an attention-mode chip", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:incident"] }),
      shell("b", { tags: ["pin:incident"], activity: "question" }),
      shell("c", { tags: ["pin:incident"], activity: "working" }),
    ]);
    const incident = chipOf(chips, "incident");
    expect(incident.attention).toEqual([key("a"), key("b")]);
    expect(incident.working).toEqual([key("c")]);
    expect(incident.shown).toBe(2);
  });

  it("asks for attention when a budget stopped a member that still waits for its agent", () => {
    const waiting = {
      status: "interrupted" as const,
      pendingBackgroundTasks: [{ taskId: "agent", kind: "subagent" as const }],
    };
    const chip = chipOf(
      resolve([
        shell("going", { overrides: waiting }),
        shell("stopped", {
          overrides: {
            ...waiting,
            pause: {
              cutRunId: null,
              causes: [{ type: "budget", id: "budget-1", at: "2026-06-20T02:00:00.000Z" }],
            },
          },
        }),
      ]),
      "pin",
    );
    expect(chip).toMatchObject({ working: [key("going")], attention: [key("stopped")] });
  });

  it("counts working members for focus and every member for total", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:focus"] }),
      shell("b", { tags: ["pin:focus"], activity: "working" }),
      shell("c", { tags: ["pin:follow-up"] }),
      shell("d", { tags: ["pin:follow-up"], activity: "working" }),
    ]);
    expect(chipOf(chips, "focus").shown).toBe(1);
    expect(chipOf(chips, "follow-up").shown).toBe(2);
  });

  it("counts a snoozed member but lists it in no Pinned row", () => {
    const pin = chipOf(resolve([shell("a", { overrides: snoozedOverrides }), shell("b")]), "pin");
    expect(pin.snoozed).toEqual([key("a")]);
    expect(pin.attention).toEqual([key("b")]);
    expect(pin.rows).toEqual([key("b")]);
    expect(pin.shown).toBe(2);
  });

  it("leaves a backgrounded member out of the rows only while that shelf is on", () => {
    const threads = [shell("a", { tags: ["backgrounded"] })];
    expect(chipOf(resolve(threads, { backgroundedShelfEnabled: true }), "pin").rows).toEqual([]);
    expect(chipOf(resolve(threads), "pin").rows).toEqual([key("a")]);
  });

  it("leaves out unpinned, settled, archived and hidden threads", () => {
    const hidden = shell("hidden");
    const chips = resolve(
      [
        shell("unpinned", { overrides: { pinnedAt: null } }),
        shell("settled", { overrides: { settledOverride: "settled" } }),
        shell("archived", { overrides: { archivedAt: at("2026-06-20T05:00:00.000Z") } }),
        hidden,
      ],
      { hidden: new Set([threadKey({ environmentId: primary, threadId: hidden.id })]) },
    );
    expect(chips).toEqual([]);
  });

  describe("across environments", () => {
    const withLabel = (slug: string, overrides: Partial<PinTagDefinition>) => ({
      ...DEFAULT_PIN_TAGS.find((tag) => tag.slug === slug)!,
      ...overrides,
    });

    it("counts a class the thread's own catalog removed as pin", () => {
      const chips = resolve([shell("b", { tags: ["pin:focus"], environmentId: other })], {
        catalogs: new Map([
          [primary, DEFAULT_PIN_TAGS],
          [other, DEFAULT_PIN_TAGS.filter((tag) => tag.slug !== "focus")],
        ]),
      });
      expect(slugs(chips)).toEqual(["pin"]);
      expect(chipOf(chips, "pin").members).toEqual([key("b", other)]);
    });

    it("shows the primary environment's look for a class both have", () => {
      const quiet = withLabel("incident", { alert: "quiet", label: "Their incident" });
      const chips = resolve([shell("b", { tags: ["pin:incident"], environmentId: other })], {
        catalogs: new Map([
          [other, [quiet, ...DEFAULT_PIN_TAGS.slice(1)]],
          [primary, DEFAULT_PIN_TAGS],
        ]),
      });
      expect(chipOf(chips, "incident").definition).toMatchObject({
        label: "Incident",
        alert: "urgent",
      });
    });

    it("orders the primary environment's classes first, then the others'", () => {
      const deploys = withLabel("focus", { slug: "deploys", label: "Deploys" });
      const chips = resolve(
        [
          shell("a", { tags: ["pin:deploys"], environmentId: other }),
          shell("b", { tags: ["pin:incident"] }),
        ],
        {
          catalogs: new Map([
            [other, [deploys]],
            [primary, DEFAULT_PIN_TAGS],
          ]),
        },
      );
      expect(chips.map((chip) => [chip.slug, chip.definition.label])).toEqual([
        ["incident", "Incident"],
        ["deploys", "Deploys"],
      ]);
    });
  });

  describe("owed", () => {
    it("owes a failed run or a request the user has not seen", () => {
      const chips = resolve([
        shell("failed-unseen"),
        shell("failed-seen", { visited: "2026-06-20T02:30:00.000Z" }),
        shell("question-unseen", { activity: "question", visited: "2026-06-20T02:30:00.000Z" }),
        shell("never-visited", { visited: null }),
      ]);
      expect(chipOf(chips, "pin").owed).toEqual([
        key("failed-unseen"),
        key("question-unseen"),
        key("never-visited"),
      ]);
    });

    it("owes nothing for a run that just completed, was interrupted or never ran", () => {
      const chips = resolve([
        shell("done", { activity: "done" }),
        shell("interrupted", { overrides: { status: "interrupted" } }),
        shell("fresh", { activity: "fresh" }),
      ]);
      expect(chipOf(chips, "pin").owed).toEqual([]);
    });

    it("owes a run stopped by a usage limit or ending on a plan to accept", () => {
      const chips = resolve([
        shell("limited", { overrides: { lastErrorClass: "usage_limit" } }),
        shell("plan", {
          activity: "done",
          overrides: { interactionMode: "plan", hasActionableProposedPlan: true },
        }),
      ]);
      expect(chipOf(chips, "pin").owed).toEqual([key("limited"), key("plan")]);
    });

    it("owes nothing while the budget pauses a run, and again once it stays stopped", () => {
      const until = "2026-06-20T04:00:00.000Z";
      const limit = { lastErrorClass: "usage_limit" as const };
      const chips = resolve([
        shell("paused", { overrides: { ...limit, budgetStop: { state: "paused", until } } }),
        shell("checking", { overrides: { ...limit, budgetStop: { state: "checking" } } }),
        shell("stopped", { overrides: { ...limit, budgetStop: { state: "stopped" } } }),
      ]);
      expect(chipOf(chips, "pin")).toMatchObject({
        working: [key("paused"), key("checking")],
        attention: [key("stopped")],
        owed: [key("stopped")],
      });
    });

    it("owes a budget alert while the thread works on, until it is opened", () => {
      const startedAt = at("2026-06-20T00:00:00.000Z");
      const over = (visited: string) =>
        shell("over", {
          activity: "working",
          visited,
          overrides: {
            budget: {
              id: ThreadBudgetId.make("budget"),
              startedAt,
              changedAt: startedAt,
              offsetUsd: 0,
              usd: 10,
              dueAt: null,
              hard: false,
              wentOnTo: {},
              usedUsd: 11,
              warnedPercent: { usd: 100, due: 0 },
              linked: [],
              alerts: { over: { key: "budget:over", at: at("2026-06-20T03:00:00.000Z") } },
            },
          },
        });
      expect(chipOf(resolve([over("2026-06-20T02:00:00.000Z")]), "pin")).toMatchObject({
        working: [],
        attention: [key("over")],
        owed: [key("over")],
      });
      expect(chipOf(resolve([over("2026-06-20T03:00:00.000Z")]), "pin")).toMatchObject({
        working: [key("over")],
        attention: [],
        owed: [],
      });
    });

    it("owes nothing for a run that completed after an earlier usage limit", () => {
      const chips = resolve([
        shell("recovered", {
          activity: "done",
          overrides: {
            lastErrorClass: "usage_limit",
            usageLimitResetAt: "2026-06-20T01:30:00.000Z",
          },
        }),
      ]);
      expect(chipOf(chips, "pin").owed).toEqual([]);
    });

    it("is settled by a visit on another device before this client loads", () => {
      const thread = shell("a", {
        activity: "question",
        visited: "2026-06-20T03:05:00.000Z",
      });
      const chips = resolve([thread], { now: "2026-06-20T03:10:00.000Z" });
      expect(chipOf(chips, "pin").owed).toEqual([]);
    });

    it("takes the visit time the caller merges in", () => {
      const chips = resolve([shell("a")], { lastVisitedAt: () => "2026-06-20T02:30:00.000Z" });
      expect(chipOf(chips, "pin").owed).toEqual([]);
    });

    it("owes a child's approval made after the last visit, until the parent is opened", () => {
      const parent = (visited: string) =>
        shell("parent", {
          activity: "done",
          childRequest: childApproval("child-request-1", "2026-06-20T05:00:00.000Z"),
          visited,
          // Opening the parent moves its own updatedAt past the visit; the child's time decides.
          overrides: { updatedAt: at("2026-06-20T07:00:00.000Z") },
        });
      const before = chipOf(resolve([parent("2026-06-20T04:00:00.000Z")]), "pin");
      expect(before.owed).toEqual([key("parent")]);
      expect(before.entryKeys).toContain(`${key("parent")}:child-request-1`);
      const opened = chipOf(resolve([parent("2026-06-20T06:00:00.000Z")]), "pin");
      expect(opened.owed).toEqual([]);
      expect(opened.entryKeys).not.toContain(`${key("parent")}:child-request-1`);
    });
  });

  describe("entry keys", () => {
    it("adds one for each owed member, keyed by what it waits on", () => {
      const first = chipOf(resolve([shell("a", { run: "run-1" })]), "pin");
      const second = chipOf(resolve([shell("a", { run: "run-2" })]), "pin");
      expect(first.entryKeys).toEqual([key("a"), `${key("a")}:run-1`]);
      expect(second.entryKeys).toEqual([key("a"), `${key("a")}:run-2`]);
    });

    it("adds none for a run that failed while the user was in the thread", () => {
      const seen = shell("a", { visited: "2026-06-20T02:00:01.000Z" });
      expect(chipOf(resolve([seen]), "pin").entryKeys).toEqual([key("a")]);
    });

    it("adds none for a working member", () => {
      expect(chipOf(resolve([shell("a", { activity: "working" })]), "pin").entryKeys).toEqual([
        key("a"),
      ]);
    });
  });
});

describe("chipDefinition", () => {
  const deploys = { ...DEFAULT_PIN_TAGS[1]!, slug: "deploys", label: "Deploys" };
  const theirFocus = { ...DEFAULT_PIN_TAGS[1]!, label: "Their focus" };
  const both: PinTagCatalogs = new Map([
    [other, [theirFocus, deploys]],
    [primary, DEFAULT_PIN_TAGS],
  ]);

  it("prefers the primary environment's definition", () => {
    expect(chipDefinition("focus", both, primary)?.label).toBe("Focus");
  });

  it("falls back to the first environment that has the class", () => {
    expect(chipDefinition("deploys", both, primary)?.label).toBe("Deploys");
    expect(chipDefinition("focus", both, null)?.label).toBe("Their focus");
  });

  it("knows pin with no catalog and nothing else", () => {
    expect(chipDefinition("pin", new Map(), null)?.slug).toBe("pin");
    expect(chipDefinition("deploys", new Map(), null)).toBe(null);
  });
});

describe("resolvePinSelection", () => {
  const seenAll = (chips: ReadonlyArray<PinChip>) =>
    Object.fromEntries(chips.map((chip) => [chip.slug, chip.entryKeys]));

  it("opens the first chip when nothing was picked", () => {
    const chips = resolve([shell("a", { tags: ["pin:focus"] })]);
    expect(resolvePinSelection(chips, null, {})).toEqual(["focus"]);
  });

  it("opens incident from collapsed when it gets a new waiting member", () => {
    const before = resolve([
      shell("a", { tags: ["pin:incident"] }),
      shell("f", { tags: ["pin:focus"] }),
    ]);
    const seen = seenAll(before);
    expect(resolvePinSelection(before, [], seen)).toEqual([]);
    const after = resolve([
      shell("a", { tags: ["pin:incident"] }),
      shell("b", { tags: ["pin:incident"] }),
      shell("f", { tags: ["pin:focus"] }),
    ]);
    expect(resolvePinSelection(after, [], seen)).toEqual(["incident"]);
  });

  it("keeps the user's pick when a collapsed incident has nothing new", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:incident"] }),
      shell("f", { tags: ["pin:focus"] }),
    ]);
    expect(resolvePinSelection(chips, ["focus"], seenAll(chips))).toEqual(["focus"]);
  });

  it("skips a chip with no Pinned rows as the default and for auto-add", () => {
    const chips = resolve([
      shell("i", { tags: ["pin:incident"], overrides: snoozedOverrides }),
      shell("f1", { tags: ["pin:focus"] }),
      shell("f2", { tags: ["pin:focus"] }),
    ]);
    expect(chipOf(chips, "incident").rows).toEqual([]);
    expect(resolvePinSelection(chips, null, {})).toEqual(["focus"]);
    expect(resolvePinSelection(chips, [], {})).toEqual([]);
  });

  it("adds a chip that is not auto-add only when picked", () => {
    const before = resolve([shell("f", { tags: ["pin:focus"] }), shell("p")]);
    const seen = seenAll(before);
    const after = resolve([shell("f", { tags: ["pin:focus"] }), shell("p"), shell("q")]);
    expect(resolvePinSelection(after, ["focus"], seen)).toEqual(["focus"]);
  });

  it("falls back to the first chip when none of the picked ones is left", () => {
    const chips = resolve([shell("f", { tags: ["pin:focus"] }), shell("p")]);
    expect(resolvePinSelection(chips, ["follow-up"], seenAll(chips))).toEqual(["focus"]);
  });

  it("shows nothing when there are no chips", () => {
    expect(resolvePinSelection([], null, {})).toEqual([]);
  });

  it("reads a class named like an object property as unseen", () => {
    const constructorClass = { ...DEFAULT_PIN_TAGS[0]!, slug: "constructor", label: "Ctor" };
    const chips = resolve([shell("a", { tags: ["pin:constructor"] })], {
      catalogs: new Map([[primary, [constructorClass, ...DEFAULT_PIN_TAGS]]]),
    });
    expect(resolvePinSelection(chips, null, {})).toEqual(["constructor"]);
  });

  it("chooses the default from the rows the sidebar lists", () => {
    const chips = resolve([
      shell("i", { tags: ["pin:incident"] }),
      shell("f1", { tags: ["pin:focus"] }),
      shell("f2", { tags: ["pin:focus"] }),
    ]);
    const listed = new Set([key("f1"), key("f2")]);
    const narrowed = chips.map((chip) => ({
      ...chip,
      rows: chip.rows.filter((row) => listed.has(row)),
    }));
    expect(resolvePinSelection(narrowed, null, {})).toEqual(["focus"]);
  });

  it("keeps a collapsed chip shut when the newer of two owed items clears", () => {
    const both = shell("a", {
      tags: ["pin:incident"],
      activity: "question",
      overrides: { status: "failed", latestRunCompletedAt: at("2026-06-20T02:00:00.000Z") },
    });
    const before = resolve([both]);
    const { picked, seen } = nextPinSelection(["incident"], before, "incident", false);
    const runOnly = shell("a", { tags: ["pin:incident"] });
    expect(resolvePinSelection(resolve([runOnly]), picked, seen)).toEqual([]);
  });

  it("reopens a collapsed chip for a second child approval", () => {
    const parent = (request: PendingSubagentRequest) =>
      shell("parent", {
        tags: ["pin:incident"],
        activity: "done",
        childRequest: request,
        visited: "2026-06-20T04:00:00.000Z",
        overrides: { updatedAt: at("2026-06-20T04:30:00.000Z") },
      });
    const first = resolve([parent(childApproval("child-request-1", "2026-06-20T05:00:00.000Z"))]);
    const { picked, seen } = nextPinSelection(["incident"], first, "incident", false);
    expect(resolvePinSelection(first, picked, seen)).toEqual([]);
    const second = resolve([parent(childApproval("child-request-2", "2026-06-20T06:00:00.000Z"))]);
    expect(resolvePinSelection(second, picked, seen)).toEqual(["incident"]);
  });
});

describe("nextPinSelection", () => {
  const chips = resolve([
    shell("a", { tags: ["pin:incident"] }),
    shell("f", { tags: ["pin:focus"] }),
    shell("p"),
  ]);

  it("picks only the clicked chip", () => {
    expect(nextPinSelection(["incident", "focus"], chips, "pin", false).picked).toEqual(["pin"]);
  });

  it("collapses the only open chip when clicked again", () => {
    expect(nextPinSelection(["focus"], chips, "focus", false).picked).toEqual([]);
  });

  it("toggles the clicked chip with a modifier", () => {
    expect(nextPinSelection(["focus"], chips, "pin", true).picked).toEqual(["focus", "pin"]);
    expect(nextPinSelection(["focus", "pin"], chips, "focus", true).picked).toEqual(["pin"]);
  });

  it("marks every chip's entries seen, so a collapsed incident stays collapsed", () => {
    const { picked, seen } = nextPinSelection(["incident"], chips, "incident", false);
    expect(seen).toEqual(Object.fromEntries(chips.map((chip) => [chip.slug, chip.entryKeys])));
    expect(resolvePinSelection(chips, picked, seen)).toEqual([]);
  });
});

describe("createPinChipsAtom", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const settings: PinChipSettings = {
    catalogs,
    primaryEnvironmentId: primary,
    backgroundedShelfEnabled: false,
    lastVisitedAt: serverLastVisitedAt,
  };
  const setup = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    const threadShellsAtom = Atom.make(threads);
    const chipsAtom = createPinChipsAtom({
      threadShellsAtom,
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      settingsAtom: Atom.make(settings),
    });
    const registry = AtomRegistry.make();
    registry.mount(chipsAtom);
    return { registry, threadShellsAtom, chipsAtom };
  };

  it("keeps its identity while an unpinned thread streams", () => {
    const pinned = [shell("a", { tags: ["pin:incident"] }), shell("b")];
    const streaming = (count: number) =>
      shell("streaming", { activity: "working", overrides: { pinnedAt: null, itemCount: count } });
    const { registry, threadShellsAtom, chipsAtom } = setup([...pinned, streaming(1)]);
    const first = registry.get(chipsAtom);
    for (const count of [2, 3, 4]) registry.set(threadShellsAtom, [...pinned, streaming(count)]);
    expect(registry.get(chipsAtom)).toBe(first);
  });

  it("keeps its identity when a pinned thread changes nothing chips show", () => {
    const { registry, threadShellsAtom, chipsAtom } = setup([shell("a", { activity: "working" })]);
    const first = registry.get(chipsAtom);
    registry.set(threadShellsAtom, [
      shell("a", { activity: "working", overrides: { title: "Renamed" } }),
    ]);
    expect(registry.get(chipsAtom)).toBe(first);
  });

  it("moves a member out of snoozed when its snooze ends with no shell change", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-06-20T04:30:00.000Z"));
    const snoozed = shell("a", {
      tags: ["pin:incident"],
      overrides: {
        snoozedUntil: at("2026-06-20T05:00:00.000Z"),
        snoozedAt: at("2026-06-20T04:00:00.000Z"),
      },
    });
    const { registry, chipsAtom } = setup([snoozed]);
    expect(chipOf(registry.get(chipsAtom), "incident").snoozed).toEqual([key("a")]);
    vi.advanceTimersByTime(31 * 60_000);
    const incident = chipOf(registry.get(chipsAtom), "incident");
    expect(incident.snoozed).toEqual([]);
    expect(incident.rows).toEqual([key("a")]);
    expect(incident.owed).toEqual([key("a")]);
  });

  it("caps the snooze timer for a long snooze, and an early wake re-arms once", () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-06-20T04:30:00.000Z");
    vi.setSystemTime(start);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const maxDelay = 2_147_483_647;
    const snoozed = shell("a", {
      tags: ["pin:incident"],
      overrides: {
        snoozedUntil: at("2026-07-20T04:30:00.000Z"),
        snoozedAt: at("2026-06-20T04:00:00.000Z"),
      },
    });
    const { registry, chipsAtom } = setup([snoozed]);
    expect(chipOf(registry.get(chipsAtom), "incident").snoozed).toEqual([key("a")]);
    const delays = () => setTimeoutSpy.mock.calls.map((call) => call[1]);
    expect(delays()).toEqual([maxDelay]);

    vi.advanceTimersByTime(maxDelay);
    expect(chipOf(registry.get(chipsAtom), "incident").snoozed).toEqual([key("a")]);
    const remaining = Date.parse("2026-07-20T04:30:00.000Z") - (start + maxDelay);
    expect(delays()).toEqual([maxDelay, remaining]);
    setTimeoutSpy.mockRestore();
  });

  it("rebuilds when a pinned thread changes class", () => {
    const { registry, threadShellsAtom, chipsAtom } = setup([shell("a")]);
    const first = registry.get(chipsAtom);
    registry.set(threadShellsAtom, [shell("a", { tags: ["pin:incident"] })]);
    const next = registry.get(chipsAtom);
    expect(next).not.toBe(first);
    expect(slugs(next)).toEqual(["incident"]);
  });
});
