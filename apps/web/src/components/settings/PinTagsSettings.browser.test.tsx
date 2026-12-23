import {
  DEFAULT_PIN_TAGS,
  MAX_PIN_TAGS,
  PinTagsPatch,
  PLAIN_PIN_TAG_DEFINITION,
  type PinTagDefinition,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { projectIconColorClassName } from "../../projectIconOptions";

interface MockEnvironment {
  environmentId: string;
  label: string;
  supported: boolean;
  pinTags: ReadonlyArray<PinTagDefinition> | undefined;
}

const state = vi.hoisted(() => ({
  environments: [] as MockEnvironment[],
  scopeKind: "all" as "all" | "environment" | "project" | "checkout",
  targetId: null as string | null,
  notificationMode: "notifications" as string,
  canWrite: true,
  // Environments the token cannot write settings on.
  readOnly: [] as string[],
  // Every pinned thread shell, unfiltered: what the delete and reset questions count.
  threadShells: [] as Array<{
    environmentId: string;
    id: string;
    pinnedAt: string | null;
    source: { tags: string[] };
  }>,
  saves: [] as Array<ReadonlyArray<PinTagDefinition>>,
  // While held, a save is shown in `targets` only (as the real scope context does for a write in
  // flight) and reaches the environments' own settings when `releaseSaves` runs.
  holdSaves: false,
  inFlight: [] as Array<ReadonlyArray<PinTagDefinition>>,
  rerender: null as (() => Promise<void>) | null,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environments = state.environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      serverConfig: {
        environment: { capabilities: { threadPinTags: environment.supported } },
        settings: { pinTags: environment.pinTags },
      },
    }));
    // `targets` carry the settings with writes in flight applied; the environments' own do not.
    const written = (environmentId: string) =>
      state.targetId === null || environmentId === state.targetId;
    const targets = state.environments
      .filter((environment) => environment.supported)
      .map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
        projectId: null,
        settings: {
          pinTags: written(environment.environmentId)
            ? (state.inFlight.at(-1) ?? environment.pinTags)
            : environment.pinTags,
        },
        sources: {},
      }));
    return {
      scope: { kind: state.scopeKind },
      environments,
      connectedEnvironments: environments,
      targets,
      target: targets.find((target) => target.environmentId === state.targetId),
    };
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: string }>) =>
    new Set(
      environments
        .filter(({ environmentId }) => state.canWrite && !state.readOnly.includes(environmentId))
        .map(({ environmentId }) => environmentId),
    )) as never,
}));
vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShells: (() => state.threadShells) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((select: (settings: unknown) => unknown) =>
    select({
      ...DEFAULT_UNIFIED_SETTINGS,
      notificationMode: state.notificationMode,
    })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => (patch: { pinTags?: ReadonlyArray<PinTagDefinition> }) => {
    const { pinTags } = patch;
    if (pinTags === undefined) return;
    state.saves.push(pinTags);
    if (state.holdSaves) {
      state.inFlight.push(pinTags);
      void state.rerender?.();
      return;
    }
    applySave(pinTags);
  },
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock(import("./SettingsScopeNotice"), () => ({
  SettingsScopeNotice: (({ children }: { children: ReactNode }) => (
    <div data-testid="scope-notice">{children}</div>
  )) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
}));

import { PinTagsSettingsPanel } from "./PinTagsSettings";

/** The server takes the write: the environments it targets now hold `pinTags`. */
function applySave(pinTags: ReadonlyArray<PinTagDefinition>) {
  for (const environment of state.environments) {
    const written = state.targetId === null || environment.environmentId === state.targetId;
    if (environment.supported && written) environment.pinTags = pinTags;
  }
  void state.rerender?.();
}

/** Every held save returns: the last list is what the environments now hold. */
function releaseSaves() {
  const last = state.inFlight.at(-1);
  state.inFlight = [];
  if (last !== undefined) applySave(last);
}

const tag = (slug: string, fields: Partial<PinTagDefinition> = {}): PinTagDefinition => ({
  ...PLAIN_PIN_TAG_DEFINITION,
  slug,
  label: slug.replace(/^./, (first) => first.toUpperCase()),
  ...fields,
});

const catalogOf = (size: number): ReadonlyArray<PinTagDefinition> => [
  ...Array.from({ length: size - 1 }, (_, index) => tag(`class-${index}`)),
  PLAIN_PIN_TAG_DEFINITION,
];

const PINNED_AT = "2026-12-01T00:00:00.000Z";
/** A thread shell as `useQuietThreadShells` yields it: pinned (unless `pinnedAt` is null) with classes. */
const pinnedShell = (
  environmentId: string,
  id: string,
  slugs: ReadonlyArray<string>,
  pinnedAt: string | null = PINNED_AT,
) => ({ environmentId, id, pinnedAt, source: { tags: slugs.map((slug) => `pin:${slug}`) } });

/** `count` pinned shells in env-a carrying `slug`. */
const pinnedAs = (slug: string, count: number, environmentId = "env-a") =>
  Array.from({ length: count }, (_, index) =>
    pinnedShell(environmentId, `${slug}-${index}`, [slug]),
  );

interface MountOptions {
  readonly environments?: ReadonlyArray<
    Partial<MockEnvironment> & Pick<MockEnvironment, "environmentId">
  >;
  readonly pinTags?: ReadonlyArray<PinTagDefinition>;
  readonly scopeKind?: typeof state.scopeKind;
  readonly targetId?: string | null;
  readonly notificationMode?: string;
  /** The token holds settings-write on every environment in scope. */
  readonly canWrite?: boolean;
  readonly readOnly?: ReadonlyArray<string>;
  readonly threadShells?: typeof state.threadShells;
  /** Saves stay in flight until `releaseSaves`. */
  readonly holdSaves?: boolean;
}

const isPinTagsPatch = Schema.is(PinTagsPatch);
let initial: ReadonlyArray<PinTagDefinition> = DEFAULT_PIN_TAGS;

let liveSession: AsyncDisposable | null = null;

async function mount(options: MountOptions = {}) {
  // A test that failed or timed out may have left its screen up: clear it before this one.
  await Promise.resolve(liveSession?.[Symbol.asyncDispose]()).catch(() => undefined);
  const environments = options.environments ?? [
    { environmentId: "env-a", pinTags: options.pinTags ?? DEFAULT_PIN_TAGS },
  ];
  state.environments = environments.map((environment) => ({
    label: environment.environmentId,
    supported: true,
    pinTags: DEFAULT_PIN_TAGS,
    ...environment,
  }));
  state.scopeKind = options.scopeKind ?? "all";
  state.targetId = options.targetId ?? null;
  state.notificationMode = options.notificationMode ?? "notifications";
  state.canWrite = options.canWrite ?? true;
  state.readOnly = [...(options.readOnly ?? [])];
  state.threadShells = options.threadShells ?? [];
  state.holdSaves = options.holdSaves ?? false;
  state.inFlight = [];
  initial = state.environments.find((environment) => environment.supported)?.pinTags ?? [];
  // A test that timed out is not aborted: its disposer runs during a later test. Each mount
  // keeps its own saves and clears `rerender` only while it still owns it.
  const saves: Array<ReadonlyArray<PinTagDefinition>> = [];
  state.saves = saves;
  // The count badge shows from the `sm` breakpoint and the editor is two columns from `lg`.
  await page.viewport(1280, 900);
  const screen = await render(<PinTagsSettingsPanel />);
  // A rerender still in flight when the screen is disposed overlaps two `act` scopes and leaves
  // React unable to flush the next test's render, so the disposer waits for them.
  const rerenders = new Set<Promise<void>>();
  const rerender = () => {
    const pending = screen
      .rerender(<PinTagsSettingsPanel />)
      .finally(() => rerenders.delete(pending));
    rerenders.add(pending);
    return pending;
  };
  state.rerender = rerender;
  let disposed = false;
  const session = {
    async [Symbol.asyncDispose]() {
      if (disposed) return;
      disposed = true;
      if (state.rerender === rerender) state.rerender = null;
      if (liveSession === session) liveSession = null;
      try {
        await Promise.allSettled(rerenders);
        // `PinTagsPatch` rejects a full list without `pin`; the server drops the whole write.
        for (const saved of saves) {
          expect(isPinTagsPatch(saved)).toBe(true);
          expect(saved.some((definition) => definition.slug === "pin")).toBe(true);
        }
      } finally {
        await screen[Symbol.asyncDispose]();
      }
    },
  };
  liveSession = session;
  return session;
}

const grip = (label: string) => page.getByRole("button", { name: `Reorder ${label}`, exact: true });
const rowOf = (label: string): Locator => page.elementLocator(grip(label).element().parentElement!);
const rowLabels = () =>
  page
    .getByRole("button", { name: /^Reorder / })
    .elements()
    .map((element) => element.getAttribute("aria-label")!.replace(/^Reorder /, ""));
const openEditor = (label: string) =>
  userEvent.click(page.getByRole("button", { name: `Edit ${label}`, exact: true }));
const deleteButton = (label: string) =>
  page.getByRole("button", { name: `Delete ${label}`, exact: true });
const addButton = () => page.getByRole("button", { name: "Add a tag", exact: true });
const addTagButton = () => page.getByRole("button", { name: "Add tag", exact: true });
const resetButton = () =>
  page.getByRole("button", { name: "Reset pin tags to default", exact: true });
const dialog = () => page.getByRole("alertdialog");
// Matches part of the text; toHaveTextContent here wants the whole of it.
const expectText = (locator: Locator, text: string) =>
  vi.waitFor(() => expect(locator.element().textContent).toContain(text));
const useEverywhereButton = () =>
  page.getByRole("button", { name: "Use these everywhere", exact: true });
const differingNotice = () => page.getByRole("status").filter({ hasText: "different pin tags" });
const unsupportedNotice = () =>
  page.getByRole("status").filter({ hasText: "cannot store pin tags yet" });

// A DOM click, for the controls a real pointer cannot reach (a covered or off-screen button).
const press = (locator: Locator) => (locator.element() as HTMLElement).click();

const isDisabled = (element: Element) =>
  (element as HTMLButtonElement).disabled ||
  element.getAttribute("aria-disabled") === "true" ||
  element.hasAttribute("data-disabled");
const expectDisabled = (locator: Locator) =>
  vi.waitFor(() => expect(isDisabled(locator.element())).toBe(true));
const expectEnabled = (locator: Locator) =>
  vi.waitFor(() => expect(isDisabled(locator.element())).toBe(false));

async function choose(name: string, option: string) {
  await userEvent.click(page.getByRole("combobox", { name, exact: true }));
  await userEvent.click(page.getByRole("option", { name: option, exact: true }));
}
const segment = (group: string, name: string) =>
  page.getByRole("group", { name: group, exact: true }).getByRole("button", { name, exact: true });

/** The one save: the list as mounted, with `patch` on the class `slug`. */
function expectOnlyChange(slug: string, patch: Partial<PinTagDefinition>) {
  expect(state.saves).toHaveLength(1);
  expect(state.saves[0]).toEqual(
    initial.map((definition) =>
      definition.slug === slug ? { ...definition, ...patch } : definition,
    ),
  );
}

describe("PinTagsSettingsPanel rows", () => {
  it("draws one row per class in list order", async () => {
    await using _screen = await mount();
    await expect.element(grip("Incident")).toBeInTheDocument();
    expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]);
  });

  it("follows a custom order and length", async () => {
    await using _screen = await mount({
      pinTags: [tag("zeta"), tag("alpha"), PLAIN_PIN_TAG_DEFINITION],
    });
    await expect.element(grip("Zeta")).toBeInTheDocument();
    expect(rowLabels()).toEqual(["Zeta", "Alpha", "Pin"]);
  });

  it("shows each row's chip, slug and count-mode badge", async () => {
    await using _screen = await mount();
    const incident = rowOf("Incident");
    await expect.element(incident.getByText("Incident", { exact: true })).toBeInTheDocument();
    await expect.element(incident.getByText("incident", { exact: true })).toBeInTheDocument();
    await expect.element(incident.getByText("Waiting on me", { exact: true })).toBeVisible();
    await expect.element(rowOf("Focus").getByText("Working", { exact: true })).toBeVisible();
    await expect.element(rowOf("Follow-up").getByText("All", { exact: true })).toBeVisible();
    await expect.element(rowOf("Pin").getByText("All", { exact: true })).toBeVisible();
    await expect
      .element(rowOf("Follow-up").getByText("follow-up", { exact: true }))
      .toBeInTheDocument();
  });

  it("draws the chip in the class's colour", async () => {
    await using _screen = await mount();
    const chip = rowOf("Incident").element().querySelector("span.rounded-md")!;
    for (const name of projectIconColorClassName("red").split(" ")) {
      expect(chip.classList.contains(name)).toBe(true);
    }
    expect(chip.querySelector("svg")).not.toBeNull();
  });

  it("badges an urgent class Urgent and a quiet class Quiet, and a normal one not at all", async () => {
    await using _screen = await mount({
      pinTags: [
        tag("loud", { alert: "urgent" }),
        tag("hush", { alert: "quiet" }),
        tag("plain", { alert: "normal" }),
        PLAIN_PIN_TAG_DEFINITION,
      ],
    });
    await expect.element(grip("Loud")).toBeInTheDocument();
    await expect.element(rowOf("Loud").getByText("Urgent", { exact: true })).toBeVisible();
    await expect.element(rowOf("Hush").getByText("Quiet", { exact: true })).toBeVisible();
    for (const text of ["Urgent", "Quiet", "Normal"]) {
      expect(rowOf("Plain").getByText(text, { exact: true }).elements()).toHaveLength(0);
    }
    expect(rowOf("Hush").getByText("Urgent", { exact: true }).elements()).toHaveLength(0);
    expect(rowOf("Loud").getByText("Quiet", { exact: true }).elements()).toHaveLength(0);
  });

  it("shows a bolt on a class that adds itself to the filter and on no other", async () => {
    await using _screen = await mount();
    await expect.element(grip("Incident")).toBeInTheDocument();
    await expect
      .element(rowOf("Incident").getByLabelText("Auto-add to filter"))
      .toBeInTheDocument();
    for (const label of ["Focus", "Follow-up", "Pin"]) {
      expect(rowOf(label).getByLabelText("Auto-add to filter").elements()).toHaveLength(0);
    }
  });
});

describe("PinTagsSettingsPanel delete", () => {
  it("disables delete for pin, and does nothing when it is pressed", async () => {
    await using _screen = await mount();
    await expectDisabled(deleteButton("Pin"));
    press(deleteButton("Pin"));
    expect(state.saves).toEqual([]);
    expect(dialog().elements()).toHaveLength(0);
    await expectEnabled(deleteButton("Incident"));
  });

  it("deletes a class no thread carries at once, with no question", async () => {
    await using _screen = await mount();
    await userEvent.click(deleteButton("Follow-up"));
    expect(dialog().elements()).toHaveLength(0);
    expect(state.saves).toEqual([
      DEFAULT_PIN_TAGS.filter((definition) => definition.slug !== "follow-up"),
    ]);
    await vi.waitFor(() => expect(rowLabels()).toEqual(["Incident", "Focus", "Pin"]));
  });

  it("deletes at once when no pinned thread carries it", async () => {
    await using _screen = await mount({
      threadShells: [pinnedShell("env-a", "t1", ["incident"]), pinnedShell("env-a", "t2", [])],
    });
    await userEvent.click(deleteButton("Focus"));
    expect(dialog().elements()).toHaveLength(0);
    expect(state.saves).toHaveLength(1);
  });

  it("asks first when pinned threads carry the class, and says how many stay pinned", async () => {
    await using _screen = await mount({ threadShells: pinnedAs("focus", 2) });
    await userEvent.click(deleteButton("Focus"));
    await expect.element(dialog()).toBeVisible();
    await expectText(dialog(), "Delete Focus?");
    await expectText(dialog(), "2 threads are pinned as Focus. They stay pinned, as plain Pin.");
    expect(state.saves).toEqual([]);
  });

  it("says thread, not threads, for one", async () => {
    await using _screen = await mount({ threadShells: pinnedAs("focus", 1) });
    await userEvent.click(deleteButton("Focus"));
    await expectText(dialog(), "1 thread is pinned as Focus. It stays pinned, as plain Pin.");
  });

  it("counts the members of the class being deleted, not of another", async () => {
    await using _screen = await mount({
      threadShells: [...pinnedAs("incident", 3), ...pinnedAs("focus", 2)],
    });
    await userEvent.click(deleteButton("Incident"));
    await expectText(dialog(), "3 threads are pinned as Incident.");
  });

  it("saves without the class only on Delete tag", async () => {
    await using _screen = await mount({ threadShells: pinnedAs("focus", 2) });
    await userEvent.click(deleteButton("Focus"));
    await userEvent.click(page.getByRole("button", { name: "Delete tag", exact: true }));
    expect(state.saves).toEqual([
      DEFAULT_PIN_TAGS.filter((definition) => definition.slug !== "focus"),
    ]);
    await vi.waitFor(() => expect(dialog().elements()).toHaveLength(0));
    expect(rowLabels()).toEqual(["Incident", "Follow-up", "Pin"]);
  });

  it("saves nothing when the question is cancelled", async () => {
    await using _screen = await mount({ threadShells: pinnedAs("focus", 2) });
    await userEvent.click(deleteButton("Focus"));
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await vi.waitFor(() => expect(dialog().elements()).toHaveLength(0));
    expect(state.saves).toEqual([]);
    expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]);
  });
});

describe("PinTagsSettingsPanel editor", () => {
  it("opens with Edit and closes with Close", async () => {
    await using _screen = await mount();
    const edit = page.getByRole("button", { name: "Edit Focus", exact: true });
    await expect.element(edit).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(edit);
    const close = page.getByRole("button", { name: "Close Focus", exact: true });
    await expect.element(close).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByRole("textbox", { name: "Label", exact: true })).toBeVisible();
    await userEvent.click(close);
    await expect
      .element(page.getByRole("textbox", { name: "Label", exact: true }))
      .not.toBeInTheDocument();
    expect(state.saves).toEqual([]);
  });

  it("shows every control, filled from the class", async () => {
    await using _screen = await mount();
    await openEditor("Incident");
    await expect
      .element(page.getByRole("textbox", { name: "Label", exact: true }))
      .toHaveValue("Incident");
    await expectText(page.getByLabelText("Slug", { exact: true }), "incident");
    expect(page.getByRole("textbox", { name: "Slug", exact: true }).elements()).toHaveLength(0);
    await expect
      .element(page.getByRole("textbox", { name: "Description", exact: true }))
      .toHaveValue(DEFAULT_PIN_TAGS[0]!.description);
    await expect
      .element(page.getByRole("button", { name: "Icon and color for Incident", exact: true }))
      .toBeVisible();
    await expect
      .element(segment("Chip counts", "Waiting on me"))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(segment("Alert", "Urgent")).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("combobox", { name: "Animation", exact: true }))
      .toHaveTextContent("Ring");
    await expect
      .element(page.getByRole("combobox", { name: "Sound", exact: true }))
      .toHaveTextContent("Default");
    await expect
      .element(page.getByRole("combobox", { name: "Repeat alert", exact: true }))
      .toHaveTextContent("Every 5 min");
    await expect
      .element(page.getByRole("switch", { name: "Auto-add to filter", exact: true }))
      .toBeChecked();
  });

  it("opens one class at a time", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await openEditor("Incident");
    await expect
      .element(page.getByRole("button", { name: "Edit Focus", exact: true }))
      .toBeInTheDocument();
    expect(page.getByRole("textbox", { name: "Label", exact: true }).elements()).toHaveLength(1);
    await expect
      .element(page.getByRole("textbox", { name: "Label", exact: true }))
      .toHaveValue("Incident");
  });

  it("commits a new label on blur, saving the whole list with only that class changed", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    const label = page.getByRole("textbox", { name: "Label", exact: true });
    await userEvent.fill(label, "Heads up");
    expect(state.saves).toEqual([]);
    await userEvent.tab();
    expectOnlyChange("focus", { label: "Heads up" });
    expect(state.saves[0]).toHaveLength(DEFAULT_PIN_TAGS.length);
    await vi.waitFor(() =>
      expect(rowLabels()).toEqual(["Incident", "Heads up", "Follow-up", "Pin"]),
    );
  });

  it("commits a new label on Enter", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.fill(page.getByRole("textbox", { name: "Label", exact: true }), "Deep work");
    await userEvent.keyboard("{Enter}");
    expectOnlyChange("focus", { label: "Deep work" });
  });

  it("trims a label before it saves", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.fill(page.getByRole("textbox", { name: "Label", exact: true }), "  Spaced  ");
    await userEvent.keyboard("{Enter}");
    expectOnlyChange("focus", { label: "Spaced" });
  });

  it("puts the old label back when it is emptied, and saves nothing", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    const label = page.getByRole("textbox", { name: "Label", exact: true });
    await userEvent.fill(label, "");
    await userEvent.tab();
    await expect.element(label).toHaveValue("Focus");
    expect(state.saves).toEqual([]);
  });

  it("puts the old label back when it is only spaces", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    const label = page.getByRole("textbox", { name: "Label", exact: true });
    await userEvent.fill(label, "   ");
    await userEvent.keyboard("{Enter}");
    await expect.element(label).toHaveValue("Focus");
    expect(state.saves).toEqual([]);
  });

  it("saves nothing when the label is left as it was", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.click(page.getByRole("textbox", { name: "Label", exact: true }));
    await userEvent.tab();
    expect(state.saves).toEqual([]);
  });

  it("shows the slug of an existing tag as text, not a field", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    expect(page.getByRole("textbox", { name: "Slug", exact: true }).elements()).toHaveLength(0);
    await expectText(page.getByLabelText("Slug", { exact: true }), "focus");
    await userEvent.tab();
    expect(state.saves).toEqual([]);
    await expect
      .element(page.getByRole("button", { name: "Copy slug", exact: true }))
      .toBeVisible();
  });

  it("changes the icon from the popover and keeps the colour", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.click(
      page.getByRole("button", { name: "Icon and color for Focus", exact: true }),
    );
    await userEvent.fill(page.getByRole("searchbox", { name: "Search Lucide icons" }), "flame");
    await userEvent.click(page.getByRole("button", { name: "Flame", exact: true }));
    expectOnlyChange("focus", { icon: "flame" });
  });

  it("changes the colour from the popover and keeps the icon", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.click(
      page.getByRole("button", { name: "Icon and color for Focus", exact: true }),
    );
    await userEvent.click(
      page
        .getByRole("group", { name: "Icon color" })
        .getByRole("button", { name: "Green", exact: true }),
    );
    expectOnlyChange("focus", { color: "green" });
  });

  it("changes Chip counts", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await expect.element(segment("Chip counts", "Working")).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(segment("Chip counts", "Waiting on me"));
    expectOnlyChange("focus", { countMode: "attention" });
    await expect.element(rowOf("Focus").getByText("Waiting on me", { exact: true })).toBeVisible();
  });

  it("saves nothing when the selected Chip counts option is pressed again", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.click(segment("Chip counts", "Working"));
    expect(state.saves).toEqual([]);
    await expect.element(segment("Chip counts", "Working")).toHaveAttribute("aria-pressed", "true");
  });

  it("changes Animation", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await choose("Animation", "Pop");
    expectOnlyChange("focus", { animation: "pop" });
    await expect
      .element(page.getByRole("combobox", { name: "Animation", exact: true }))
      .toHaveTextContent("Pop");
  });

  it("disables Play animation while the animation is None", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await expectDisabled(page.getByRole("button", { name: "Play animation", exact: true }));
    await choose("Animation", "Ring");
    await expectEnabled(page.getByRole("button", { name: "Play animation", exact: true }));
  });

  it("changes Alert", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.click(segment("Alert", "Urgent"));
    expectOnlyChange("focus", { alert: "urgent" });
    await expect.element(rowOf("Focus").getByText("Urgent", { exact: true })).toBeVisible();
  });

  it("changes Sound", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await choose("Sound", "Chime");
    expectOnlyChange("focus", { sound: "chime" });
  });

  it("changes Repeat alert while the class can remind", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    const repeat = page.getByRole("combobox", { name: "Repeat alert", exact: true });
    await expectEnabled(repeat);
    await expect.element(repeat).toHaveTextContent("Off");
    await choose("Repeat alert", "Every 10 min");
    expectOnlyChange("focus", { remind: "10m" });
  });

  it("disables Repeat alert and shows it Off when Alert is Quiet, whatever the class stored", async () => {
    await using _screen = await mount({
      pinTags: [tag("hush", { alert: "quiet", remind: "5m" }), PLAIN_PIN_TAG_DEFINITION],
    });
    await openEditor("Hush");
    const repeat = page.getByRole("combobox", { name: "Repeat alert", exact: true });
    await expectDisabled(repeat);
    await expect.element(repeat).toHaveTextContent("Off");
    expect(state.saves).toEqual([]);
  });

  it("disables Repeat alert and shows it Off when Sound is None, whatever the class stored", async () => {
    await using _screen = await mount({
      pinTags: [tag("mute", { sound: "none", remind: "10m" }), PLAIN_PIN_TAG_DEFINITION],
    });
    await openEditor("Mute");
    const repeat = page.getByRole("combobox", { name: "Repeat alert", exact: true });
    await expectDisabled(repeat);
    await expect.element(repeat).toHaveTextContent("Off");
    await expectDisabled(page.getByRole("button", { name: "Play sound", exact: true }));
    expect(state.saves).toEqual([]);
  });

  it("turns Repeat alert off in the editor as soon as Alert goes Quiet", async () => {
    await using _screen = await mount();
    await openEditor("Incident");
    const repeat = page.getByRole("combobox", { name: "Repeat alert", exact: true });
    await expectEnabled(repeat);
    await expect.element(repeat).toHaveTextContent("Every 5 min");
    await userEvent.click(segment("Alert", "Quiet"));
    expect(state.saves).toHaveLength(1);
    expect(state.saves[0]!.find((definition) => definition.slug === "incident")!.alert).toBe(
      "quiet",
    );
    await expectDisabled(repeat);
    await expect.element(repeat).toHaveTextContent("Off");
  });

  it("turns Repeat alert off in the editor as soon as Sound goes None", async () => {
    await using _screen = await mount();
    await openEditor("Incident");
    await choose("Sound", "None");
    expect(state.saves[0]!.find((definition) => definition.slug === "incident")!.sound).toBe(
      "none",
    );
    const repeat = page.getByRole("combobox", { name: "Repeat alert", exact: true });
    await expectDisabled(repeat);
    await expect.element(repeat).toHaveTextContent("Off");
  });

  it("changes Auto-add", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    const autoAdd = page.getByRole("switch", { name: "Auto-add to filter", exact: true });
    await expect.element(autoAdd).not.toBeChecked();
    await userEvent.click(autoAdd);
    expectOnlyChange("focus", { autoAdd: true });
    await expect.element(autoAdd).toBeChecked();
    await expect.element(rowOf("Focus").getByLabelText("Auto-add to filter")).toBeInTheDocument();
  });

  it("turns Auto-add off", async () => {
    await using _screen = await mount();
    await openEditor("Incident");
    await userEvent.click(page.getByRole("switch", { name: "Auto-add to filter", exact: true }));
    expectOnlyChange("incident", { autoAdd: false });
  });

  it("changes the Description, and lets it be emptied", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    const description = page.getByRole("textbox", { name: "Description", exact: true });
    await userEvent.fill(description, "Heads-down work");
    await userEvent.keyboard("{Enter}");
    expectOnlyChange("focus", { description: "Heads-down work" });
    state.saves = [];
    initial = state.environments[0]!.pinTags!;
    await userEvent.fill(description, "");
    await userEvent.tab();
    expectOnlyChange("focus", { description: "" });
  });

  it("saves the whole list, in order, with every other class untouched", async () => {
    await using _screen = await mount();
    await openEditor("Follow-up");
    await choose("Sound", "Bell");
    const saved = state.saves[0]!;
    expect(saved.map((definition) => definition.slug)).toEqual([
      "incident",
      "focus",
      "follow-up",
      "pin",
    ]);
    for (const definition of saved) {
      if (definition.slug === "follow-up") continue;
      expect(definition).toBe(
        DEFAULT_PIN_TAGS.find((original) => original.slug === definition.slug),
      );
    }
  });

  it("edits a class in a full list and the save still holds pin", async () => {
    await using _screen = await mount({ pinTags: catalogOf(MAX_PIN_TAGS) });
    await openEditor("Class-3");
    await userEvent.click(segment("Alert", "Urgent"));
    expect(state.saves).toHaveLength(1);
    expect(state.saves[0]).toHaveLength(MAX_PIN_TAGS);
    expect(isPinTagsPatch(state.saves[0])).toBe(true);
  });

  it("warns beside Alert when notifications are off on this device", async () => {
    await using _screen = await mount({ notificationMode: "off" });
    await openEditor("Focus");
    await expect
      .element(page.getByLabelText("Notifications are off on this device"))
      .toBeInTheDocument();
  });

  it("does not warn when notifications are on", async () => {
    await using _screen = await mount({ notificationMode: "notifications" });
    await openEditor("Focus");
    await expect.element(segment("Alert", "Normal")).toBeVisible();
    expect(page.getByLabelText("Notifications are off on this device").elements()).toHaveLength(0);
  });

  it("does not warn about a quiet class, which is silent by choice", async () => {
    await using _screen = await mount({
      notificationMode: "off",
      pinTags: [tag("hush", { alert: "quiet" }), PLAIN_PIN_TAG_DEFINITION],
    });
    await openEditor("Hush");
    await expect.element(segment("Alert", "Quiet")).toBeVisible();
    expect(page.getByLabelText("Notifications are off on this device").elements()).toHaveLength(0);
  });

  it("shows the warning as Alert leaves Quiet", async () => {
    await using _screen = await mount({
      notificationMode: "off",
      pinTags: [tag("hush", { alert: "quiet" }), PLAIN_PIN_TAG_DEFINITION],
    });
    await openEditor("Hush");
    await userEvent.click(segment("Alert", "Normal"));
    await expect
      .element(page.getByLabelText("Notifications are off on this device"))
      .toBeInTheDocument();
  });
});

describe("PinTagsSettingsPanel add", () => {
  it("opens a draft row from the plus button, which is then disabled", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await expect.element(page.getByRole("textbox", { name: "Label", exact: true })).toHaveFocus();
    await expect.element(page.getByRole("textbox", { name: "Slug", exact: true })).toHaveValue("");
    await expectDisabled(addButton());
    await expectDisabled(addTagButton());
    expect(state.saves).toEqual([]);
  });

  it("lets the slug follow the label", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    const label = page.getByRole("textbox", { name: "Label", exact: true });
    const slug = page.getByRole("textbox", { name: "Slug", exact: true });
    await userEvent.type(label, "Customer Escalations!");
    await expect.element(slug).toHaveValue("customer-escalations");
    await userEvent.clear(label);
    await userEvent.type(label, "Billing");
    await expect.element(slug).toHaveValue("billing");
  });

  it("stops following the label once the slug is edited", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    const label = page.getByRole("textbox", { name: "Label", exact: true });
    const slug = page.getByRole("textbox", { name: "Slug", exact: true });
    await userEvent.type(label, "Billing");
    await userEvent.fill(slug, "money");
    await userEvent.type(label, " Team");
    await expect.element(slug).toHaveValue("money");
  });

  it("adds the tag at the end with the new-tag defaults, saves the whole list and opens its editor", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(
      page.getByRole("textbox", { name: "Label", exact: true }),
      "Customer Escalations!",
    );
    await expectEnabled(addTagButton());
    await userEvent.click(addTagButton());
    expect(state.saves).toEqual([
      [
        ...DEFAULT_PIN_TAGS,
        {
          slug: "customer-escalations",
          label: "Customer Escalations!",
          description: "",
          icon: "tag",
          color: "gray",
          animation: "none",
          countMode: "total",
          autoAdd: false,
          alert: "normal",
          sound: "default",
          remind: "off",
        },
      ],
    ]);
    await expect
      .element(page.getByRole("button", { name: "Close Customer Escalations!", exact: true }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(addTagButton()).not.toBeInTheDocument();
    await expectEnabled(addButton());
    expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin", "Customer Escalations!"]);
  });

  it("adds on Enter in the label", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(
      page.getByRole("textbox", { name: "Label", exact: true }),
      "Billing{Enter}",
    );
    expect(state.saves).toHaveLength(1);
    expect(state.saves[0]!.at(-1)).toMatchObject({ slug: "billing", label: "Billing" });
  });

  it("adds with a slug typed by hand", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "Billing");
    await userEvent.fill(page.getByRole("textbox", { name: "Slug", exact: true }), "money-2");
    await userEvent.click(addTagButton());
    expect(state.saves[0]!.at(-1)).toMatchObject({ slug: "money-2", label: "Billing" });
  });

  it("disables Add tag while the slug is empty", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "Billing");
    await expectEnabled(addTagButton());
    await userEvent.clear(page.getByRole("textbox", { name: "Slug", exact: true }));
    await expectDisabled(addTagButton());
    press(addTagButton());
    expect(state.saves).toEqual([]);
  });

  it("disables Add tag when the label gives no slug", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "!!!");
    await expect.element(page.getByRole("textbox", { name: "Slug", exact: true })).toHaveValue("");
    await expectDisabled(addTagButton());
  });

  it("disables Add tag when the slug is invalid, and says why", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "Billing");
    const slug = page.getByRole("textbox", { name: "Slug", exact: true });
    for (const invalid of ["Has Space", "-lead", "double--dash", "under_score"]) {
      await userEvent.fill(slug, invalid);
      await expectDisabled(addTagButton());
      await expect
        .element(page.getByText("Use lowercase letters, numbers and single dashes"))
        .toBeVisible();
      await expect.element(slug).toHaveAttribute("aria-invalid", "true");
    }
    await userEvent.fill(slug, "fine-now");
    await expectEnabled(addTagButton());
    expect(
      page.getByText("Use lowercase letters, numbers and single dashes").elements(),
    ).toHaveLength(0);
  });

  it("disables Add tag when the slug is taken, and names it", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "Incident");
    await expect.element(page.getByText('"incident" is already a tag')).toBeVisible();
    await expectDisabled(addTagButton());
    await userEvent.fill(page.getByRole("textbox", { name: "Slug", exact: true }), "pin");
    await expect.element(page.getByText('"pin" is already a tag')).toBeVisible();
    await expectDisabled(addTagButton());
    press(addTagButton());
    expect(state.saves).toEqual([]);
  });

  it("disables Add tag while the label is empty, even with a good slug", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.fill(page.getByRole("textbox", { name: "Slug", exact: true }), "fine-slug");
    await expectDisabled(addTagButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "   ");
    await expectDisabled(addTagButton());
  });

  it("discards the draft on Cancel, and the plus button works again", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "Billing");
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await expect.element(addTagButton()).not.toBeInTheDocument();
    expect(state.saves).toEqual([]);
    await expectEnabled(addButton());
    await userEvent.click(addButton());
    await expect.element(page.getByRole("textbox", { name: "Label", exact: true })).toHaveValue("");
  });

  it("discards the draft on Escape in the label", async () => {
    await using _screen = await mount();
    await userEvent.click(addButton());
    await userEvent.type(
      page.getByRole("textbox", { name: "Label", exact: true }),
      "Billing{Escape}",
    );
    await expect.element(addTagButton()).not.toBeInTheDocument();
    expect(state.saves).toEqual([]);
  });

  it("closes an open editor when the draft opens", async () => {
    await using _screen = await mount();
    await openEditor("Focus");
    await userEvent.click(addButton());
    await expect
      .element(page.getByRole("button", { name: "Edit Focus", exact: true }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("disables the plus button at 12 tags, and does nothing when it is pressed", async () => {
    await using _screen = await mount({ pinTags: catalogOf(MAX_PIN_TAGS) });
    await expect.element(grip("Class-0")).toBeInTheDocument();
    await expectDisabled(addButton());
    press(addButton());
    expect(addTagButton().elements()).toHaveLength(0);
  });

  it("keeps the plus button on at 11 tags, and the 12th save holds pin", async () => {
    await using _screen = await mount({ pinTags: catalogOf(MAX_PIN_TAGS - 1) });
    await expect.element(grip("Class-0")).toBeInTheDocument();
    await expectEnabled(addButton());
    await userEvent.click(addButton());
    await userEvent.type(
      page.getByRole("textbox", { name: "Label", exact: true }),
      "Twelfth{Enter}",
    );
    expect(state.saves).toHaveLength(1);
    expect(state.saves[0]).toHaveLength(MAX_PIN_TAGS);
    expect(isPinTagsPatch(state.saves[0])).toBe(true);
    await vi.waitFor(() => expectDisabled(addButton()));
  });
});

describe("PinTagsSettingsPanel reorder", () => {
  it("saves the reordered list after a keyboard drag: focus the grip, Space, ArrowDown, Space", async () => {
    await using _screen = await mount();
    grip("Incident").element().focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard(" ");
    await vi.waitFor(() => expect(state.saves).toHaveLength(1));
    expect(state.saves[0]!.map((definition) => definition.slug)).toEqual([
      "focus",
      "incident",
      "follow-up",
      "pin",
    ]);
    expect(state.saves[0]).toEqual([
      DEFAULT_PIN_TAGS[1],
      DEFAULT_PIN_TAGS[0],
      DEFAULT_PIN_TAGS[2],
      DEFAULT_PIN_TAGS[3],
    ]);
    await vi.waitFor(() => expect(rowLabels()).toEqual(["Focus", "Incident", "Follow-up", "Pin"]));
  });

  it("moves a class up with ArrowUp", async () => {
    await using _screen = await mount();
    grip("Follow-up").element().focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.keyboard(" ");
    await vi.waitFor(() => expect(state.saves).toHaveLength(1));
    expect(state.saves[0]!.map((definition) => definition.slug)).toEqual([
      "incident",
      "follow-up",
      "focus",
      "pin",
    ]);
  });

  it("saves nothing when the drag is cancelled with Escape", async () => {
    await using _screen = await mount();
    grip("Incident").element().focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]));
    expect(state.saves).toEqual([]);
  });

  it("saves nothing when the class is dropped where it started", async () => {
    await using _screen = await mount();
    grip("Focus").element().focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard(" ");
    await vi.waitFor(() => expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]));
    expect(state.saves).toEqual([]);
  });
});

describe("PinTagsSettingsPanel reset", () => {
  const custom = DEFAULT_PIN_TAGS.map((definition) =>
    definition.slug === "focus" ? { ...definition, label: "Deep work" } : definition,
  );

  it("is hidden while the list is the defaults", async () => {
    await using _screen = await mount();
    await expect.element(addButton()).toBeVisible();
    expect(resetButton().elements()).toHaveLength(0);
  });

  it("shows once the list is not the defaults, and saves the defaults", async () => {
    await using _screen = await mount({ pinTags: custom });
    await userEvent.click(resetButton());
    expect(state.saves).toEqual([DEFAULT_PIN_TAGS]);
    await vi.waitFor(() => expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]));
    await vi.waitFor(() => expect(resetButton().elements()).toHaveLength(0));
  });

  it("shows when only the order differs", async () => {
    await using _screen = await mount({
      pinTags: [
        DEFAULT_PIN_TAGS[1]!,
        DEFAULT_PIN_TAGS[0]!,
        DEFAULT_PIN_TAGS[2]!,
        DEFAULT_PIN_TAGS[3]!,
      ],
    });
    await expect.element(resetButton()).toBeVisible();
  });

  it("shows when a class is missing", async () => {
    await using _screen = await mount({
      pinTags: [DEFAULT_PIN_TAGS[0]!, DEFAULT_PIN_TAGS[3]!],
    });
    await expect.element(resetButton()).toBeVisible();
  });

  it("shows when the shown list is the defaults but another environment's differs", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", pinTags: DEFAULT_PIN_TAGS },
        { environmentId: "env-b", pinTags: custom },
      ],
    });
    await expect.element(resetButton()).toBeVisible();
    await userEvent.click(resetButton());
    expect(state.saves).toEqual([DEFAULT_PIN_TAGS]);
  });
});

describe("PinTagsSettingsPanel without settings-write", () => {
  it("lists the classes with nothing to change them", async () => {
    await using _screen = await mount({ canWrite: false });
    await expect.element(grip("Incident")).toBeInTheDocument();
    expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]);
    await expectDisabled(grip("Incident"));
    await expectDisabled(deleteButton("Incident"));
    await expect.element(addButton()).not.toBeInTheDocument();
    await expect.element(resetButton()).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Edit Incident", exact: true }))
      .not.toBeInTheDocument();
    expect(state.saves).toEqual([]);
  });

  it("offers no reset or use-everywhere where both would show with settings-write", async () => {
    const custom = [tag("zeta"), PLAIN_PIN_TAG_DEFINITION];
    const environments = [
      { environmentId: "env-a", pinTags: custom },
      { environmentId: "env-b", pinTags: DEFAULT_PIN_TAGS },
    ];
    {
      await using _screen = await mount({ environments });
      await expect.element(resetButton()).toBeInTheDocument();
      await expect.element(useEverywhereButton()).toBeInTheDocument();
    }
    await using _screen = await mount({ environments, canWrite: false });
    await expect.element(grip("Zeta")).toBeInTheDocument();
    await expect.element(resetButton()).not.toBeInTheDocument();
    await expect.element(useEverywhereButton()).not.toBeInTheDocument();
  });

  it("stays editable when only an environment without pin tags is read-only", async () => {
    await using _screen = await mount({
      environments: [{ environmentId: "env-a" }, { environmentId: "env-old", supported: false }],
      readOnly: ["env-old"],
    });
    await expect.element(addButton()).toBeInTheDocument();
    await expectEnabled(grip("Incident"));
  });
});

describe("PinTagsSettingsPanel scope", () => {
  const envA = DEFAULT_PIN_TAGS;
  const envB = DEFAULT_PIN_TAGS.map((definition) =>
    definition.slug === "focus" ? { ...definition, label: "Deep work" } : definition,
  );

  it("shows the first environment's list and names the other when two lists differ", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Laptop", pinTags: envA },
        { environmentId: "env-b", label: "Work server", pinTags: envB },
      ],
    });
    await expect.element(grip("Focus")).toBeInTheDocument();
    const notice = differingNotice();
    await expectText(notice, "Work server has different pin tags");
    await expectText(notice, "Use these everywhere");
    const tip = notice.getByLabelText(/Set differently on Work server: focus\./);
    await expect.element(tip).toBeInTheDocument();
    expect(tip.element().getAttribute("aria-label")).toContain(
      "Use these everywhere replaces those lists with this one.",
    );
    expect(rowLabels()).toEqual(["Incident", "Focus", "Follow-up", "Pin"]);
  });

  it("names every environment whose list differs", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Laptop", pinTags: envA },
        { environmentId: "env-b", label: "Work server", pinTags: envB },
        { environmentId: "env-c", label: "Cloud box", pinTags: [PLAIN_PIN_TAG_DEFINITION] },
        { environmentId: "env-d", label: "Twin", pinTags: envA },
      ],
    });
    const notice = differingNotice();
    await expectText(notice, "Work server, Cloud box has different pin tags");
    const tip = notice.element().querySelector("[aria-label]")!.getAttribute("aria-label")!;
    expect(tip).toContain("Missing on Cloud box: incident, focus, follow-up.");
    expect(notice.element().textContent).not.toContain("Twin");
  });

  it("shows no notice when every environment agrees", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Laptop", pinTags: envA },
        {
          environmentId: "env-b",
          label: "Work server",
          pinTags: envA.map((definition) => ({ ...definition })),
        },
      ],
    });
    await expect.element(grip("Focus")).toBeInTheDocument();
    expect(differingNotice().elements()).toHaveLength(0);
  });

  it("saves the shown list to every environment on Use these everywhere", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Laptop", pinTags: envA },
        { environmentId: "env-b", label: "Work server", pinTags: envB },
      ],
    });
    await userEvent.click(page.getByRole("button", { name: "Use these everywhere", exact: true }));
    expect(state.saves).toEqual([envA]);
    expect(state.environments.map((environment) => environment.pinTags)).toEqual([envA, envA]);
    await vi.waitFor(() => expect(differingNotice().elements()).toHaveLength(0));
  });

  it("names an environment whose server cannot store pin tags", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Laptop", pinTags: envA },
        { environmentId: "env-b", label: "Old server", supported: false, pinTags: undefined },
      ],
    });
    await expect.element(grip("Focus")).toBeInTheDocument();
    const notice = unsupportedNotice();
    await expect
      .element(notice)
      .toHaveTextContent(
        "Old server cannot store pin tags yet. Update it to use them there; its pinned threads stay plain pins.",
      );
    expect(differingNotice().elements()).toHaveLength(0);
    await expect.element(addButton()).toBeVisible();
  });

  it("does not compare an unsupported environment's list with the shown one", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Laptop", pinTags: envA },
        { environmentId: "env-b", label: "Old server", supported: false, pinTags: envB },
      ],
    });
    await expect.element(grip("Focus")).toBeInTheDocument();
    expect(differingNotice().elements()).toHaveLength(0);
  });

  it("shows no list, add or reset when no environment can store pin tags", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a", label: "Old server", supported: false, pinTags: undefined },
        { environmentId: "env-b", label: "Older server", supported: false, pinTags: undefined },
      ],
    });
    await expectText(unsupportedNotice(), "Old server, Older server cannot store pin tags yet");
    expect(page.getByRole("button", { name: /^Reorder / }).elements()).toHaveLength(0);
    expect(addButton().elements()).toHaveLength(0);
    expect(resetButton().elements()).toHaveLength(0);
    expect(state.saves).toEqual([]);
  });

  it.each(["project", "checkout"] as const)(
    "shows a notice instead of the list in %s scope",
    async (scopeKind) => {
      await using _screen = await mount({ scopeKind });
      await expect
        .element(page.getByTestId("scope-notice"))
        .toHaveTextContent(
          "Pin tags belong to an environment. Choose all environments or one to edit them.",
        );
      expect(page.getByRole("button", { name: /^Reorder / }).elements()).toHaveLength(0);
      expect(addButton().elements()).toHaveLength(0);
      expect(resetButton().elements()).toHaveLength(0);
    },
  );

  it("shows the list and no notice in all-environments scope", async () => {
    await using _screen = await mount({ scopeKind: "all" });
    await expect.element(grip("Incident")).toBeInTheDocument();
    expect(page.getByTestId("scope-notice").elements()).toHaveLength(0);
  });

  it("edits the chosen environment's list in environment scope", async () => {
    await using _screen = await mount({
      scopeKind: "environment",
      environments: [{ environmentId: "env-b", label: "Work server", pinTags: envB }],
      targetId: "env-b",
    });
    await expect.element(grip("Deep work")).toBeInTheDocument();
    expect(page.getByTestId("scope-notice").elements()).toHaveLength(0);
    await userEvent.click(deleteButton("Follow-up"));
    expect(state.saves).toEqual([envB.filter((definition) => definition.slug !== "follow-up")]);
  });
});

describe("PinTagsSettingsPanel saves in flight", () => {
  const autoAdd = () => page.getByRole("switch", { name: "Auto-add to filter", exact: true });
  const slugsOf = (list: ReadonlyArray<PinTagDefinition>) =>
    list.map((definition) => definition.slug);

  it("keeps the first edit when a second is made before the first save returns", async () => {
    await using _screen = await mount({ holdSaves: true });
    await openEditor("Focus");
    await userEvent.click(segment("Alert", "Urgent"));
    expect(state.saves).toHaveLength(1);
    await userEvent.click(autoAdd());
    expect(state.saves).toHaveLength(2);
    expect(state.saves[1]!.find((definition) => definition.slug === "focus")).toMatchObject({
      alert: "urgent",
      autoAdd: true,
    });
    expect(slugsOf(state.saves[1]!)).toEqual(slugsOf(DEFAULT_PIN_TAGS));
    releaseSaves();
    await vi.waitFor(() =>
      expect(state.environments[0]!.pinTags!.find((d) => d.slug === "focus")).toMatchObject({
        alert: "urgent",
        autoAdd: true,
      }),
    );
  });

  it("keeps an added tag when another tag is edited before the add returns", async () => {
    await using _screen = await mount({ holdSaves: true });
    await userEvent.click(addButton());
    await userEvent.type(page.getByRole("textbox", { name: "Label", exact: true }), "Billing");
    await userEvent.click(addTagButton());
    expect(state.saves).toHaveLength(1);
    await openEditor("Focus");
    await userEvent.click(autoAdd());
    expect(state.saves).toHaveLength(2);
    expect(slugsOf(state.saves[1]!)).toEqual([...slugsOf(DEFAULT_PIN_TAGS), "billing"]);
    expect(state.saves[1]!.find((definition) => definition.slug === "focus")!.autoAdd).toBe(true);
  });

  it("keeps an edit made before a delete returns", async () => {
    await using _screen = await mount({ holdSaves: true });
    await openEditor("Focus");
    await userEvent.click(segment("Alert", "Urgent"));
    await userEvent.click(deleteButton("Follow-up"));
    expect(state.saves).toHaveLength(2);
    expect(slugsOf(state.saves[1]!)).toEqual(["incident", "focus", "pin"]);
    expect(state.saves[1]!.find((definition) => definition.slug === "focus")!.alert).toBe("urgent");
  });
});

describe("PinTagsSettingsPanel Play sound", () => {
  const playSound = () => page.getByRole("button", { name: "Play sound", exact: true });

  it.each(["off", "notifications"])(
    "is disabled when this device's notification mode is %s (no sound)",
    async (notificationMode) => {
      await using _screen = await mount({ notificationMode });
      await openEditor("Focus");
      await expectDisabled(playSound());
    },
  );

  it.each(["sound", "notifications-and-sound"])(
    "is enabled when this device's notification mode is %s",
    async (notificationMode) => {
      await using _screen = await mount({ notificationMode });
      await openEditor("Focus");
      await expectEnabled(playSound());
    },
  );
});

describe("PinTagsSettingsPanel delete question counts pinned threads", () => {
  it("still asks when the only pinned thread of the class is hidden by the tag filter", async () => {
    // No chip member: the filter hides the thread, but it is pinned as Focus.
    await using _screen = await mount({
      threadShells: [pinnedShell("env-a", "thread-1", ["focus"])],
    });
    await userEvent.click(deleteButton("Focus"));
    await expect.element(dialog()).toBeVisible();
    await expectText(dialog(), "1 thread is pinned as Focus. It stays pinned, as plain Pin.");
    expect(state.saves).toEqual([]);
  });

  it("counts only the class being deleted, across every environment that can store it", async () => {
    await using _screen = await mount({
      environments: [{ environmentId: "env-a" }, { environmentId: "env-b" }],
      threadShells: [
        pinnedShell("env-a", "thread-1", ["focus"]),
        pinnedShell("env-b", "thread-2", ["focus"]),
        pinnedShell("env-b", "thread-3", ["focus"]),
        pinnedShell("env-b", "thread-4", ["incident"]),
      ],
    });
    await userEvent.click(deleteButton("Focus"));
    await expectText(dialog(), "3 threads are pinned as Focus.");
  });

  it("leaves out threads of an environment that cannot store pin tags", async () => {
    await using _screen = await mount({
      environments: [
        { environmentId: "env-a" },
        { environmentId: "env-old", supported: false, pinTags: undefined },
      ],
      threadShells: [
        pinnedShell("env-a", "thread-1", ["focus"]),
        pinnedShell("env-a", "thread-2", ["focus"]),
        pinnedShell("env-old", "thread-3", ["focus"]),
      ],
    });
    await userEvent.click(deleteButton("Focus"));
    await expectText(dialog(), "2 threads are pinned as Focus.");
  });

  it("leaves out other environments' threads in single-environment scope", async () => {
    await using _screen = await mount({
      scopeKind: "environment",
      targetId: "env-a",
      environments: [{ environmentId: "env-a" }],
      threadShells: [
        pinnedShell("env-a", "thread-1", ["focus"]),
        pinnedShell("env-b", "thread-2", ["focus"]),
        pinnedShell("env-b", "thread-3", ["focus"]),
      ],
    });
    await userEvent.click(deleteButton("Focus"));
    await expectText(dialog(), "1 thread is pinned as Focus. It stays pinned, as plain Pin.");
  });

  it("deletes at once in single-environment scope when only other environments' threads carry it", async () => {
    await using _screen = await mount({
      scopeKind: "environment",
      targetId: "env-a",
      environments: [{ environmentId: "env-a" }],
      threadShells: [pinnedShell("env-b", "thread-1", ["focus"])],
    });
    await userEvent.click(deleteButton("Focus"));
    expect(dialog().elements()).toHaveLength(0);
    expect(state.saves).toHaveLength(1);
  });

  it("does not count a thread that is no longer pinned", async () => {
    await using _screen = await mount({
      threadShells: [pinnedShell("env-a", "thread-1", ["focus"], null)],
    });
    await userEvent.click(deleteButton("Focus"));
    expect(dialog().elements()).toHaveLength(0);
    expect(state.saves).toHaveLength(1);
  });
});

describe("PinTagsSettingsPanel reset question", () => {
  const withBilling = [...DEFAULT_PIN_TAGS.slice(0, 3), tag("billing"), DEFAULT_PIN_TAGS[3]!];
  const renamed = DEFAULT_PIN_TAGS.map((definition) =>
    definition.slug === "focus" ? { ...definition, label: "Deep work" } : definition,
  );
  // The confirm button's wording is the lane's; it starts with Reset.
  const confirmReset = () => dialog().getByRole("button", { name: /^reset/i });

  it("asks first when a custom class it removes has pinned threads", async () => {
    await using _screen = await mount({
      pinTags: withBilling,
      threadShells: [pinnedShell("env-a", "thread-1", ["billing"])],
    });
    await userEvent.click(resetButton());
    await expect.element(dialog()).toBeVisible();
    expect(state.saves).toEqual([]);
  });

  it("saves the defaults when the question is confirmed", async () => {
    await using _screen = await mount({
      pinTags: withBilling,
      threadShells: [pinnedShell("env-a", "thread-1", ["billing"])],
    });
    await userEvent.click(resetButton());
    await userEvent.click(confirmReset());
    expect(state.saves).toEqual([DEFAULT_PIN_TAGS]);
    await vi.waitFor(() => expect(dialog().elements()).toHaveLength(0));
  });

  it("saves nothing when the question is cancelled", async () => {
    await using _screen = await mount({
      pinTags: withBilling,
      threadShells: [pinnedShell("env-a", "thread-1", ["billing"])],
    });
    await userEvent.click(resetButton());
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await vi.waitFor(() => expect(dialog().elements()).toHaveLength(0));
    expect(state.saves).toEqual([]);
    expect(rowLabels()).toContain("Billing");
  });

  it("saves at once when no pinned thread carries a class it removes", async () => {
    await using _screen = await mount({
      pinTags: withBilling,
      threadShells: [pinnedShell("env-a", "thread-1", ["focus"])],
    });
    await userEvent.click(resetButton());
    expect(dialog().elements()).toHaveLength(0);
    expect(state.saves).toEqual([DEFAULT_PIN_TAGS]);
  });

  it("saves at once when the list only changes a default class, even if threads carry it", async () => {
    await using _screen = await mount({
      pinTags: renamed,
      threadShells: [pinnedShell("env-a", "thread-1", ["focus"])],
    });
    await userEvent.click(resetButton());
    expect(dialog().elements()).toHaveLength(0);
    expect(state.saves).toEqual([DEFAULT_PIN_TAGS]);
  });
});
