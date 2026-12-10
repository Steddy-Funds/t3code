import {
  DEFAULT_PIN_TAGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type PinTagDefinition,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  nextPinSelection,
  type PinChip,
  type PinTagCatalogs,
  resolvePinChips,
  resolvePinSelection,
} from "./pinChips.ts";

const primary = EnvironmentId.make("environment-primary");
const other = EnvironmentId.make("environment-other");
const now = "2026-06-20T12:00:00.000Z";
const at = (iso: string) => DateTime.makeUnsafe(iso);

type Activity = "waiting" | "working" | "question" | "fresh";

function shell(
  id: string,
  options: {
    readonly tags?: ReadonlyArray<string>;
    readonly activity?: Activity;
    readonly run?: string;
    readonly environmentId?: EnvironmentId;
    readonly overrides?: Partial<OrchestrationV2ThreadShell>;
  } = {},
) {
  const activity = options.activity ?? "waiting";
  const runId = RunId.make(options.run ?? `run-${id}`);
  const base: OrchestrationV2ThreadShell = {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    pinnedAt: at("2026-06-20T00:00:00.000Z"),
    tags: [...(options.tags ?? [])],
    lastVisitedAt: at("2026-06-20T01:00:00.000Z"),
  };
  const byActivity: Record<Activity, Partial<OrchestrationV2ThreadShell>> = {
    fresh: {},
    waiting: {
      latestRunId: runId,
      status: "completed",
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
  return presentThreadShell(options.environmentId ?? primary, {
    ...base,
    ...byActivity[activity],
    ...options.overrides,
  });
}

const catalogs: PinTagCatalogs = new Map([[primary, DEFAULT_PIN_TAGS]]);
const resolve = (
  threads: ReadonlyArray<ReturnType<typeof shell>>,
  options: { catalogs?: PinTagCatalogs; hidden?: ReadonlySet<string> } = {},
) =>
  resolvePinChips(threads, options.catalogs ?? catalogs, primary, {
    now,
    hiddenThreadKeys: options.hidden ?? new Set(),
  });
const slugs = (chips: ReadonlyArray<PinChip>) => chips.map((chip) => chip.slug);
const chipOf = (chips: ReadonlyArray<PinChip>, slug: string) =>
  chips.find((chip) => chip.slug === slug)!;

describe("resolvePinChips", () => {
  it("makes a chip only for classes with members, in catalog order", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:follow-up"] }),
      shell("b"),
      shell("c", { tags: ["pin:incident"] }),
    ]);
    expect(slugs(chips)).toEqual(["incident", "follow-up", "pin"]);
  });

  it("counts attention members only for an attention-mode chip", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:incident"] }),
      shell("b", { tags: ["pin:incident"], activity: "question" }),
      shell("c", { tags: ["pin:incident"], activity: "working" }),
    ]);
    const incident = chipOf(chips, "incident");
    expect(incident.attention.map((thread) => thread.id)).toEqual(["a", "b"]);
    expect(incident.working.map((thread) => thread.id)).toEqual(["c"]);
    expect(incident.shown).toBe(2);
  });

  it("counts working members for focus and every member for total", () => {
    const chips = resolve([
      shell("a", { tags: ["pin:focus", "pin:follow-up"] }),
      shell("b", { tags: ["pin:focus", "pin:follow-up"], activity: "working" }),
    ]);
    expect(chipOf(chips, "focus").shown).toBe(1);
    expect(chipOf(chips, "follow-up").shown).toBe(2);
  });

  it("puts a snoozed member apart from attention", () => {
    const chips = resolve([
      shell("a", {
        overrides: {
          snoozedUntil: at("2026-06-21T00:00:00.000Z"),
          snoozedAt: at("2026-06-20T04:00:00.000Z"),
        },
      }),
    ]);
    const pin = chipOf(chips, "pin");
    expect(pin.snoozed).toHaveLength(1);
    expect(pin.attention).toHaveLength(0);
    expect(pin.shown).toBe(1);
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

  it("counts a class no catalog defines as pin", () => {
    const chips = resolve([shell("a", { tags: ["pin:from-the-future"] })]);
    expect(slugs(chips)).toEqual(["pin"]);
    expect(chipOf(chips, "pin").members).toHaveLength(1);
  });

  it("takes a class's look from the primary environment, else the first that has it", () => {
    const remote = (slug: string, label: string): PinTagDefinition => ({
      ...DEFAULT_PIN_TAGS[1]!,
      slug,
      label,
    });
    const chips = resolve(
      [
        shell("a", { tags: ["pin:focus"], environmentId: other }),
        shell("b", { tags: ["pin:deploys"], environmentId: other }),
      ],
      {
        catalogs: new Map([
          [other, [remote("focus", "Their focus"), remote("deploys", "Deploys")]],
          [primary, DEFAULT_PIN_TAGS],
        ]),
      },
    );
    expect(chips.map((chip) => [chip.slug, chip.definition.label])).toEqual([
      ["focus", "Focus"],
      ["deploys", "Deploys"],
    ]);
  });

  it("owes a waiting member the user has not opened since it began waiting", () => {
    const chips = resolve([
      shell("unseen-run"),
      shell("seen-run", { overrides: { lastVisitedAt: at("2026-06-20T02:30:00.000Z") } }),
      shell("unseen-question", {
        activity: "question",
        overrides: { lastVisitedAt: at("2026-06-20T02:30:00.000Z") },
      }),
      shell("never-ran", { activity: "fresh" }),
    ]);
    expect(chipOf(chips, "pin").owed.map((thread) => thread.id)).toEqual([
      "unseen-run",
      "unseen-question",
    ]);
  });

  it("owes nothing on a server without visit tracking", () => {
    const { lastVisitedAt: _visited, ...untracked } = shell("a");
    const chips = resolve([untracked]);
    expect(chipOf(chips, "pin").owed).toEqual([]);
  });

  it("keys an attention member by what it waits on, so a new run is news", () => {
    const first = chipOf(resolve([shell("a", { run: "run-1" })]), "pin");
    const second = chipOf(resolve([shell("a", { run: "run-2" })]), "pin");
    expect(first.entryKeys).toHaveLength(2);
    expect(second.entryKeys.filter((key) => !first.entryKeys.includes(key))).toHaveLength(1);
    const working = chipOf(resolve([shell("a", { activity: "working" })]), "pin");
    expect(working.entryKeys).toHaveLength(1);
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
