import { appAtomRegistry } from "~/rpc/atomRegistry";
import { MailId, MailFileHash, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  type ComposerPanelPick,
  resolveComposerPanelResource,
} from "@t3tools/client-runtime/state/composer-panel";
import {
  asksForFileWindow,
  type ComposerPanelOpeningClick,
  injectHtmlRenderBootstrap,
  pagePress,
} from "@t3tools/shared/htmlRender";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { useFramedPage } from "~/hooks/useFramedPage";
import { environmentSession } from "~/state/session";
import { assetEnvironment } from "~/state/assets";
import { livePanel, panelPage } from "../../../test/composerPanel";
import { render } from "../../../test/render";
import { randomUUID } from "~/lib/utils";
import { FramedPage } from "../files/FramedPage";
import { ComposerPanel, useComposerPanelFill } from "./ComposerPanel";

const panelOfThread = (threadId: string) => ({
  owner: { environmentId: EnvironmentId.make("test"), id: ThreadId.make(threadId) },
  panel: "panel-1",
});

it("looks up a panel by filename only in the offering mail message", () => {
  const panel = { title: "Schedule", height: 120, seq: 2, page: { file: "panel.html" } };
  const id = MailId.make("4128e02b-15ca-4de6-ae18-575811032e1f");
  const sha256 = MailFileHash.make("b".repeat(64));
  const message = (seq: number, hash: MailFileHash) => ({
    by: "agent" as const,
    seq,
    files: [
      {
        name: "panel.html",
        state: "here" as const,
        page: { title: "Schedule", height: 120 },
        mimeType: "text/html",
        sha256: hash,
        bytes: 300,
      },
    ],
  });
  const first = message(1, MailFileHash.make("a".repeat(64)));
  const second = message(2, sha256);
  expect(resolveComposerPanelResource(panel, { id, messages: [first, second] })).toEqual({
    _tag: "mail-file",
    mailId: id,
    sha256,
    renderIntent: "composer-panel",
  });
  expect(resolveComposerPanelResource(panel, { id, messages: [first] })).toBeNull();
});

it("only shows one quiet line when the panel is missing", async () => {
  await using screen = await render(
    <ComposerPanel
      environmentId={EnvironmentId.make("test")}
      panel={{ title: "Schedule", height: 120, seq: 1, page: { file: "missing.html" } }}
      onFill={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Unable to load Schedule")).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
});

it("waits quietly while a mail panel file is still arriving", async () => {
  const id = MailId.make("4128e02b-15ca-4de6-ae18-575811032e1f");
  const sha256 = MailFileHash.make("d".repeat(64));
  await using screen = await render(
    <ComposerPanel
      environmentId={EnvironmentId.make("test")}
      mail={{
        id,
        messages: [
          {
            by: "agent",
            seq: 1,
            files: [
              {
                name: "panel.html",
                state: "arriving",
                page: { title: "Schedule", height: 120 },
                mimeType: "text/html",
                sha256,
                bytes: 300,
              },
            ],
          },
        ],
      }}
      panel={{ title: "Schedule", height: 120, seq: 1, page: { file: "panel.html" } }}
      onFill={vi.fn()}
    />,
  );
  expect(screen.container.textContent).toBe("");
  expect(screen.container.querySelector("iframe")).toBeNull();
});

it("keeps previous fill tracking when a write is declined", async () => {
  function Harness() {
    const [draft, setDraft] = useState("");
    const fill = useComposerPanelFill(panelOfThread("declined-write"), {
      read: () => draft,
      write: (next) => {
        if (next.length > 20) return false;
        setDraft(next);
        return true;
      },
    });
    return (
      <div>
        <output data-testid="draft">{draft}</output>
        <output data-testid="refused">{String(fill.refused)}</output>
        <button type="button" onClick={() => fill.onFill("Option A")}>
          First
        </button>
        <button type="button" onClick={() => fill.onFill("This fill is far too long to fit")}>
          Oversized
        </button>
        <button type="button" onClick={() => fill.onFill("Option B")}>
          Second
        </button>
      </div>
    );
  }

  await using screen = await render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "First" }));
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("Option A");
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("false");

  await userEvent.click(screen.getByRole("button", { name: "Oversized" }));
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("Option A");
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("true");

  await userEvent.click(screen.getByRole("button", { name: "Second" }));
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("Option B");
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("false");
});

it("replaces a cleared fill restored by undo on the next pick", async () => {
  function Harness() {
    const [history, setHistory] = useState<ReadonlyArray<string>>(["Keep."]);
    const draft = history.at(-1) ?? "";
    const pushDraft = (next: string) => {
      setHistory((current) => [...current, next]);
      return true;
    };
    const fill = useComposerPanelFill(panelOfThread("undone-clear"), {
      read: () => draft,
      write: pushDraft,
    });
    return (
      <div>
        <textarea readOnly data-testid="draft" value={draft} />
        <button type="button" onClick={() => fill.onFill("Option A")}>
          Option A
        </button>
        <button type="button" onClick={() => fill.onFill("")}>
          Clear
        </button>
        <button type="button" onClick={() => fill.onRefused()}>
          Refuse
        </button>
        <button type="button" onClick={() => setHistory((current) => current.slice(0, -1))}>
          Undo
        </button>
        <button type="button" onClick={() => fill.onFill("Option B")}>
          Option B
        </button>
      </div>
    );
  }

  await using screen = await render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Option A" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.\n\nOption A");

  await userEvent.click(screen.getByRole("button", { name: "Clear" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.");

  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.\n\nOption A");

  await userEvent.click(screen.getByRole("button", { name: "Option B" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.\n\nOption B");

  await userEvent.click(screen.getByRole("button", { name: "Refuse" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.");

  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.\n\nOption B");

  await userEvent.click(screen.getByRole("button", { name: "Option A" }));
  await expect.element(screen.getByTestId("draft")).toHaveValue("Keep.\n\nOption A");
});

it("clears an unchanged prior fill on refusal while keeping user edits", async () => {
  function Harness() {
    const [draft, setDraft] = useState("");
    const fill = useComposerPanelFill(panelOfThread("refused-pick"), {
      read: () => draft,
      write: (next) => {
        setDraft(next);
        return true;
      },
    });
    return (
      <div>
        <output data-testid="draft">{draft}</output>
        <output data-testid="refused">{String(fill.refused)}</output>
        <button type="button" onClick={() => fill.onFill("Assign to Kim")}>
          Kim
        </button>
        <button type="button" onClick={() => setDraft((current) => `${current} tomorrow`)}>
          Edit
        </button>
        <button type="button" onClick={() => fill.onRefused()}>
          Refuse
        </button>
        <button type="button" onClick={() => fill.onFill("Assign to Lee")}>
          Lee
        </button>
      </div>
    );
  }

  await using screen = await render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Kim" }));
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("Assign to Kim");
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("false");

  await userEvent.click(screen.getByRole("button", { name: "Refuse" }));
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("");
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("true");

  await userEvent.click(screen.getByRole("button", { name: "Kim" }));
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("false");
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  await userEvent.click(screen.getByRole("button", { name: "Refuse" }));
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("Assign to Kim tomorrow");
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("true");

  await userEvent.click(screen.getByRole("button", { name: "Lee" }));
  await expect.element(screen.getByTestId("refused")).toHaveTextContent("false");
});

it("offers a replaced pick until Undo or a later pick has put it back", async () => {
  function Harness() {
    const [draft, setDraft] = useState("");
    const [maxChars, setMaxChars] = useState(100);
    const fill = useComposerPanelFill(panelOfThread("replaced-pick"), {
      read: () => draft,
      write: (next) => {
        if (next.length > maxChars) return false;
        setDraft(next);
        return true;
      },
    });
    const pickFirst = (text: string) => fill.onFill(text, { isFirstOfPage: true });
    return (
      <div>
        <output data-testid="draft">{draft}</output>
        <output data-testid="replaced">{fill.replaced?.text}</output>
        <button type="button" onClick={() => pickFirst("Monday")}>
          Monday
        </button>
        <button type="button" onClick={() => pickFirst("at 09:00")}>
          Morning
        </button>
        <button type="button" onClick={() => fill.onFill("Monday at 09:00")}>
          Both
        </button>
        <button type="button" onClick={() => setMaxChars((max) => (max === 100 ? 10 : 100))}>
          Resize
        </button>
        <button type="button" onClick={() => fill.replaced?.undo()}>
          Undo
        </button>
      </div>
    );
  }

  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <Harness />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Monday" }).click();
  await screen.getByRole("button", { name: "Morning" }).click();
  await expect.element(screen.getByTestId("replaced")).toHaveTextContent("Monday");
  await screen.getByRole("button", { name: "Resize" }).click();
  await screen.getByRole("button", { name: "Undo" }).click();
  await expect.element(screen.getByTestId("replaced")).toHaveTextContent("Monday");
  await screen.getByRole("button", { name: "Resize" }).click();
  await screen.getByRole("button", { name: "Undo" }).click();
  await expect.element(screen.getByTestId("draft")).toHaveTextContent("Monday at 09:00");

  await screen.getByRole("button", { name: "Monday" }).click();
  await expect.element(screen.getByTestId("replaced")).toHaveTextContent("at 09:00");
  await screen.getByRole("button", { name: "Both" }).click();
  await expect.element(screen.getByTestId("replaced")).toBeEmptyDOMElement();
  await expect.element(screen.getByTestId("replaced")).toHaveTextContent("");
});

const day = (name: string, left: number) =>
  `<button style="position:absolute;left:${left}px;top:300px;width:90px;height:40px">${name}</button>`;
const DAYS = day("Monday", 0) + day("Tuesday", 100);
const TUESDAY = { x: 145, y: 320 };
const PICKS = `<script>
  document.addEventListener("click", (event) => {
    const day = event.composedPath().find((node) => node.localName === "button");
    if (!day) return;
    const label = day.querySelector("slot")?.assignedElements()[0] ?? day;
    window.t3Fill(label.textContent || day.ariaLabel);
  });
</script>`;

const environmentId = EnvironmentId.make("test");
const preparedConnection = Option.some({
  environmentId,
  label: "Office",
  httpBaseUrl: location.origin,
  socketUrl: "",
  httpAuthorization: null,
  target: new PrimaryConnectionTarget({
    environmentId,
    label: "Office",
    httpBaseUrl: location.origin,
    wsBaseUrl: location.origin,
  }),
});

const PANEL = { title: "Schedule", height: 160 };

const copyRequests = () =>
  performance.getEntriesByType("resource").filter(({ name }) => /doc.*t3-still=0/.test(name));

async function openReplyWithPanel(page: {
  readonly html: string;
  readonly still: string;
  readonly isShown?: boolean;
  readonly attachmentId?: string;
}) {
  const panel = { ...PANEL, page: { attachmentId: page.attachmentId ?? randomUUID() } };
  await import("~/index.css");
  await using stack = new AsyncDisposableStack();
  const response = await fetch("/__test-panel/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      html: injectHtmlRenderBootstrap(page.html, { composerPanel: true }),
      still: page.still,
    }),
  });
  const { url } = (await response.json()) as { url: string };
  const registry = stack.adopt(AtomRegistry.make(), (made) => made.dispose());
  registry
    .ensureNode(environmentSession.preparedConnectionValueAtom(environmentId))
    .setInitialValue(preparedConnection);
  const resource = resolveComposerPanelResource(panel, undefined)!;
  registry
    .ensureNode(assetEnvironment.createUrl({ environmentId, input: { resource } }))
    .setInitialValue(AsyncResult.success({ relativeUrl: url, expiresAt: 4_000_000_000_000 }));
  const onFill = vi.fn<(text: string) => void>();
  function Panel() {
    const [state, setState] = useState<string>();
    const fillsWith = (text: string, pick?: ComposerPanelPick) => {
      setState(pick?.state);
      return onFill(text);
    };
    return (
      <ComposerPanel environmentId={environmentId} panel={panel} onFill={fillsWith} state={state} />
    );
  }
  const screen = stack.use(
    await render(
      <RegistryContext value={registry}>
        <button type="button">Before</button>
        <Panel />
        <textarea aria-label="Reply" />
      </RegistryContext>,
    ),
  );
  const cover = screen.getByRole("button", { name: "Open Schedule" });
  if (page.isShown !== false) {
    const copy = screen.getByTitle("Schedule");
    await expect.element(copy).toBeVisible();
    await vi.waitFor(() => {
      const shown = copy.element() as HTMLIFrameElement;
      expect(shown.contentDocument?.body?.childElementCount).toBeGreaterThan(0);
    });
  }
  const moved = stack.move();
  return { onFill, screen, cover, [Symbol.asyncDispose]: () => moved.disposeAsync() };
}

it("the click that opens a panel presses what the reader saw there", async () => {
  await using reply = await openReplyWithPanel({ html: DAYS + PICKS, still: DAYS });
  await reply.cover.click({ position: TUESDAY });
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Tuesday"]]));

  const panel = panelPage("Schedule");
  await panel.getByRole("button", { name: "Monday" }).click();
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Tuesday"], ["Monday"]]));
  await userEvent.fill(reply.screen.getByRole("textbox", { name: "Reply" }), "Thanks");
  expect(livePanel()).toBeNull();
});

const inShadow = (rows: string, slotted = "") =>
  `<div>${slotted}<template shadowrootmode="open">${rows}</template></div>`;
const labelled = (name: string, left: number) =>
  inShadow(day("<slot></slot>", left), `<b>${name}</b>`);
const NAMES_OF_THE_PAGES_FUNCTIONS = [
  "elementFromPoint",
  "querySelectorAll",
  "getRootNode",
  "defaultView",
]
  .map((name) => `<form name="${name}"><input name="localName"><input name="parentNode"></form>`)
  .join("");

it.each([
  { page: "with its days in shadow roots", days: inShadow(day("Monday", 0)) + inShadow(DAYS) },
  { page: "with its labels in slots", days: labelled("Monday", 0) + labelled("Tuesday", 100) },
  {
    page: "that marks the day under the mouse",
    days: DAYS.replaceAll("<button", `<button onmouseenter="this.dataset.over = 'yes'"`),
  },
  {
    page: "with filled-in fields",
    days: `<input value="9:00"><input type="hidden" value="1"><input type="range" value="7">
      <input type="checkbox" checked><textarea>\nBring\nlunch</textarea>
      <select><option>Any<option selected>Room 2</select><svg><input></input></svg>${DAYS}`,
  },
  { page: "that names its forms after functions", days: NAMES_OF_THE_PAGES_FUNCTIONS + DAYS },
])("the click that opens a panel $page picks the day", async ({ days }) => {
  await using reply = await openReplyWithPanel({ html: days + PICKS, still: days });
  await reply.cover.click({ position: TUESDAY });
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Tuesday"]]));
});

it("the reader's own click in the page comes before the one that opened it", async () => {
  await using reply = await openReplyWithPanel({
    html: `${DAYS}<p>Loading</p>${PICKS}<script>
      addEventListener("pointerdown", () => document.querySelector("p").remove());
    </script>`,
    still: DAYS,
  });
  await reply.cover.click({ position: TUESDAY });
  await panelPage("Schedule").getByRole("button", { name: "Monday" }).click();
  await panelPage("Schedule").getByRole("button", { name: "Monday" }).click();
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Monday"], ["Monday"]]));
});

const COVERED = `<button aria-label="Cancel" style="position:absolute;left:0;top:290px;width:300px;height:60px"></button>`;
const pick = (name: string, left: number) =>
  `<span style="position:absolute;left:${left}px;top:260px">${name}</span>${day("Pick", left)}`;
const drawn = (circle: number, left: number) =>
  `<div><svg width="10" height="10"><circle r="${circle}"/></svg>${day("Pick", left)}</div>`;
const TUESDAY_ON = day("Tuesday", 100).replace("<button", '<button aria-pressed="true"');
const TUESDAY_MARKED = day("Tuesday", 100).replace("<button", '<button class="on"');
const TUESDAY_GOLD = day("Tuesday", 100).replace('style="', 'style="background:gold;');
const TUESDAY_SET = day("Tuesday", 100).replace("<button", "<button data-on");
const tickBox = (state: string) =>
  `<label style="position:absolute;left:100px;top:300px;width:90px;height:40px"
    onchange="window.t3Fill('Not Tuesday')"><input type="checkbox" ${state}>Tuesday</label>`;
const field = (value: string, left: number) =>
  `<input value="${value}" style="position:absolute;left:${left}px;top:260px;width:80px">${day("Pick", left)}`;
const ADD_PICKS = day("Add picks", 100);
const tick = (state: string) => `<label><input type="checkbox" ${state}>Mon</label>`;
const chosen = (monday: string, tuesday: string) =>
  `<select><option ${monday}>Mon<option ${tuesday}>Tue</select>${ADD_PICKS}`;
const valued = (value: string, left: number) =>
  day("Pick", left).replace("<button", `<button value="${value}"`);
const TUESDAY_OFF = day("Monday", 0) + day("Tuesday", 100).replace("<button", "<button disabled");

it.each([
  {
    now: "other days",
    still: DAYS,
    html: day("Friday", 0) + day("Saturday", 100),
    next: "Friday",
  },
  {
    now: "the same days in other places",
    still: DAYS,
    html: day("Monday", 100) + day("Tuesday", 0),
    next: "Monday",
  },
  { now: "something laid over the days", still: DAYS, html: DAYS + COVERED, next: "Cancel" },
  {
    now: "another button with the same text at that place",
    still: pick("Monday", 0) + pick("Tuesday", 100),
    html: pick("Monday", 100) + pick("Tuesday", 0),
    next: "Pick",
  },
  {
    now: "another button with the same text at that place in a shadow root",
    still: inShadow(pick("Monday", 0)) + inShadow(pick("Tuesday", 100)),
    html: inShadow(pick("Monday", 100)) + inShadow(pick("Tuesday", 0)),
    next: "Pick",
  },
  {
    now: "another slotted label at that place",
    still: labelled("Monday", 0) + labelled("Tuesday", 100),
    html: labelled("Monday", 100) + labelled("Tuesday", 0),
    next: "Monday",
  },
  {
    now: "another picture beside that button",
    still: drawn(2, 0) + drawn(4, 100),
    html: drawn(4, 0) + drawn(2, 100),
    next: "Pick",
  },
  { now: "that day pressed", still: DAYS, html: day("Monday", 0) + TUESDAY_ON, next: "Monday" },
  { now: "that day marked", still: DAYS, html: day("Monday", 0) + TUESDAY_MARKED, next: "Monday" },
  {
    now: "that day in another colour",
    still: DAYS,
    html: day("Monday", 0) + TUESDAY_GOLD,
    next: "Monday",
  },
  { now: "that day set", still: DAYS, html: day("Monday", 0) + TUESDAY_SET, next: "Monday" },
  {
    now: "the box of that day marked",
    still: `${day("Monday", 0)}<div>${day("Tuesday", 100)}</div>`,
    html: `${day("Monday", 0)}<div class="on">${day("Tuesday", 100)}</div>`,
    next: "Monday",
  },
  {
    now: "that day ticked",
    still: day("Monday", 0) + tickBox(""),
    html: day("Monday", 0) + tickBox("checked"),
    next: "Monday",
  },
  {
    now: "another day in the field beside that button",
    still: field("Monday", 0) + field("Tuesday", 100),
    html: field("Tuesday", 0) + field("Monday", 100),
    next: "Pick",
  },
  {
    now: "a tick the copy didn't have",
    still: tick("") + ADD_PICKS,
    html: tick("checked") + ADD_PICKS,
    next: "Add picks",
  },
  {
    now: "another choice in a list",
    still: chosen("selected", ""),
    html: chosen("", "selected"),
    next: "Add picks",
  },
  {
    now: "another note",
    still: `<textarea>Monday</textarea>${ADD_PICKS}`,
    html: `<textarea>Tuesday</textarea>${ADD_PICKS}`,
    next: "Add picks",
  },
  {
    now: "a button that stands for another day",
    still: valued("Monday", 0) + valued("Tuesday", 100),
    html: valued("Tuesday", 0) + valued("Monday", 100),
    next: "Pick",
  },
  { now: "that day switched off", still: TUESDAY_OFF, html: TUESDAY_OFF, next: "Monday" },
])("the click only opens a panel that now shows $now", async ({ still, html, next }) => {
  const last = day("Last", 310);
  await using reply = await openReplyWithPanel({ html: html + last + PICKS, still: still + last });
  await reply.cover.click({ position: TUESDAY });
  await panelPage("Schedule").getByRole("button", { name: next }).first().click();
  await panelPage("Schedule").getByRole("button", { name: "Last" }).click();
  await vi.waitFor(() => expect(reply.onFill.mock.lastCall).toEqual(["Last"]));
  expect(reply.onFill.mock.calls).toEqual([[next], ["Last"]]);
});

const choice = (type: string, group: string, name: string, left: number, top: number) =>
  `<label style="position:absolute;left:${left}px;top:${top}px;width:90px;height:40px"><input
    type="${type}" name="${group}" value="${name}">${name}</label>`;
const PICKS_WITH_TICKS = `<script>
  const fields = [...document.querySelectorAll("input")];
  for (const field of fields) field.checked = window.t3State?.includes(field.value) ?? false;
  document.addEventListener("change", () => {
    const picks = fields.filter((field) => field.checked).map((field) => field.value);
    window.t3Fill(picks.join(" at "), picks);
  });
</script>`;

it.each(["radio", "checkbox"])(
  "a day picked before stays picked when a click on the time opens the panel again (%s)",
  async (type) => {
    const form =
      choice(type, "day", "Monday", 0, 240) +
      choice(type, "day", "Tuesday", 100, 240) +
      choice(type, "time", "09:00", 0, 300) +
      choice(type, "time", "11:30", 100, 300);
    await using reply = await openReplyWithPanel({ html: form + PICKS_WITH_TICKS, still: form });
    const leaves = async () => {
      await userEvent.click(reply.screen.getByRole("textbox", { name: "Reply" }));
      expect(livePanel()).toBeNull();
    };
    await reply.cover.click({ position: { x: 145, y: 260 } });
    await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Tuesday"]]));
    await leaves();
    await reply.cover.click({ position: { x: 145, y: 320 } });
    await vi.waitFor(() => expect(reply.onFill.mock.lastCall).toEqual(["Tuesday at 11:30"]));
    await leaves();
    await reply.cover.click({ position: { x: 145, y: 320 } });
    await panelPage("Schedule").getByText("09:00").click();
    await vi.waitFor(() => expect(reply.onFill).toHaveBeenCalledTimes(3));
    expect(reply.onFill.mock.lastCall).toEqual([
      type === "radio" ? "Tuesday at 09:00" : "Tuesday at 09:00 at 11:30",
    ]);
  },
);

it("a panel's copy can't run scripts and never keeps the keyboard", async () => {
  await using reply = await openReplyWithPanel({ html: DAYS + PICKS, still: DAYS });
  const copy = reply.screen.getByTitle("Schedule").element() as HTMLIFrameElement;
  const field = reply.screen.getByRole("textbox", { name: "Reply" });
  expect(copy.getAttribute("sandbox")).toBe("allow-same-origin");
  await field.click();
  copy.focus();
  await expect.element(field).toHaveFocus();

  copy.sandbox.add("allow-scripts");
  copy.focus();
  await vi.waitFor(() => expect(document.hasFocus()).toBe(true));
  expect(document.activeElement).toBe(copy);
});

it("a panel that comes back shows its copy without loading it again", async () => {
  const panel = { html: DAYS + PICKS, still: DAYS, attachmentId: randomUUID() };
  await (await openReplyWithPanel(panel))[Symbol.asyncDispose]();
  performance.clearResourceTimings();
  await using reply = await openReplyWithPanel(panel);
  await reply.cover.click({ position: TUESDAY });
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Tuesday"]]));
  expect(copyRequests()).toHaveLength(0);
});

it("a copy too long to clean at once stays away, and the page opens", async () => {
  performance.clearResourceTimings();
  await using reply = await openReplyWithPanel({
    html: DAYS + PICKS,
    still: DAYS + "<i>1</i>".repeat(50_000),
    isShown: false,
  });
  await vi.waitFor(() => expect(copyRequests()).toHaveLength(1));
  await expect.element(reply.cover).toBeVisible();
  expect(reply.screen.getByTitle("Schedule").query()).toBeNull();
  await reply.cover.click();
  await panelPage("Schedule").getByRole("button", { name: "Monday" }).click();
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Monday"]]));
});

it("a panel stays open while the reader chooses a file, and takes keys once they are back", async () => {
  await using reply = await openReplyWithPanel({
    html: `${DAYS}<input type="file" aria-label="Statement"><script>
      document.addEventListener("keydown", ({ key }) => key === "n" && t3Fill("Next week"));
    </script>`,
    still: DAYS,
  });
  await reply.cover.click({ position: { x: 5, y: 5 } });
  await vi.waitFor(() => expect(livePanel()).not.toBeNull());
  using hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const checks = async (count: number) => {
    const before = hasFocus.mock.calls.length;
    await vi.waitFor(() =>
      expect(hasFocus.mock.calls.length).toBeGreaterThanOrEqual(before + count),
    );
  };
  const asked = new Promise((resolve) =>
    window.addEventListener("message", ({ data }) => asksForFileWindow(data) && resolve(data)),
  );
  await panelPage("Schedule").getByLabelText("Statement").click();
  await asked;
  hasFocus.mockReturnValue(false);
  await checks(5);
  expect(livePanel()).not.toBeNull();
  await expect.element(reply.cover).toBeVisible();

  reply.cover.element().addEventListener("click", () => hasFocus.mockReturnValue(true), {
    capture: true,
    once: true,
  });
  await reply.cover.click();
  await expect.element(reply.cover).not.toBeInTheDocument();
  await userEvent.keyboard("n");
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Next week"]]));

  await checks(2);
  hasFocus.mockReturnValue(false);
  await vi.waitFor(() => expect(livePanel()).toBeNull(), { timeout: 3_000 });
});

function SchedulePage(props: {
  readonly copy: string;
  readonly prepare?: () => Promise<boolean>;
  readonly onOpening: (click: ComposerPanelOpeningClick | undefined) => void;
}) {
  return (
    <FramedPage
      page={useFramedPage()}
      title="Schedule"
      still={{ src: props.copy, height: 400 }}
      onOpening={props.onOpening}
      {...(props.prepare && { prepare: props.prepare })}
      className="h-[400px]"
    >
      <p>Open page</p>
    </FramedPage>
  );
}

it("a click while a new copy loads counts for the copy on screen", async () => {
  await import("~/index.css");
  const copy = URL.createObjectURL(new Blob([DAYS], { type: "text/html" }));
  const onOpening = vi.fn<(click: ComposerPanelOpeningClick | undefined) => void>();
  await using screen = await render(<SchedulePage copy={copy} onOpening={onOpening} />);
  const onScreen = screen.getByTitle("Schedule").element() as HTMLIFrameElement;
  await vi.waitFor(() => expect(onScreen.contentDocument?.querySelector("button")).not.toBeNull());

  await screen.rerender(<SchedulePage copy="/__test-panel/hanging" onOpening={onOpening} />);
  await vi.waitFor(() => expect(document.querySelectorAll("iframe")).toHaveLength(2));
  await screen.getByRole("button", { name: "Open Schedule" }).click({ position: TUESDAY });
  expect(onOpening.mock.calls[0]?.[0]).toMatchObject(
    pagePress().pressedPlace(
      onScreen.contentDocument!,
      onScreen.contentDocument!.querySelectorAll("button")[1]!,
    ),
  );
});

it("the newest click counts when a page's address has to be renewed first", async () => {
  await import("~/index.css");
  const copy = URL.createObjectURL(new Blob([DAYS], { type: "text/html" }));
  const onOpening = vi.fn<(click: ComposerPanelOpeningClick | undefined) => void>();
  const renewed = Promise.withResolvers<boolean>();
  await using screen = await render(
    <SchedulePage copy={copy} prepare={() => renewed.promise} onOpening={onOpening} />,
  );
  const page = screen.getByTitle("Schedule").element() as HTMLIFrameElement;
  await vi.waitFor(() => expect(page.contentDocument?.querySelector("button")).not.toBeNull());
  const cover = screen.getByRole("button", { name: "Open Schedule" });
  await cover.click({ position: TUESDAY });
  await cover.click({ position: { x: 45, y: 320 } });
  expect(onOpening).not.toHaveBeenCalled();
  renewed.resolve(true);
  await vi.waitFor(() => expect(onOpening).toHaveBeenCalled());
  expect(new Set(onOpening.mock.calls.map(([click]) => click?.x))).toEqual(new Set([45]));
});

const PICTURE = "/__test-panel/204";
const otherHost = location.origin.replace(location.hostname, "127.0.0.1");
const FETCHES = `<link rel="stylesheet" href="${location.origin}${PICTURE}">
  <link rel="preconnect" href="${otherHost}"><link rel="dns-prefetch" href="${otherHost}">
  <style>@import "${location.origin}${PICTURE}"; p { background: url("${location.origin}${PICTURE}") }</style>
  <p>Days</p><img alt="" src="${location.origin}${PICTURE}"><img alt="" src="${otherHost}${PICTURE}">
  <img alt="" srcset="${location.origin}${PICTURE} 1x">
  <iframe src="${location.origin}${PICTURE}"></iframe>
  <form action="${location.origin}${PICTURE}"><button>Send</button></form>`;

it.each([
  { copy: "with a doctype", still: `<!doctype html><html lang="en"><head>${FETCHES}` },
  { copy: "without one", still: FETCHES },
  {
    copy: "with a looser policy of its own",
    still: `<meta http-equiv="Content-Security-Policy" content="default-src *">${FETCHES}`,
  },
])("a panel's copy $copy loads nothing", async ({ still }) => {
  await fetch("/__test-panel/reset", { method: "POST" });
  await using reply = await openReplyWithPanel({ html: DAYS + PICKS, still });
  const copy = reply.screen.getByTitle("Schedule").element() as HTMLIFrameElement;
  await vi.waitFor(() => {
    const first = copy.contentDocument?.head.firstElementChild;
    expect(first?.getAttribute("content")).toMatch(/^default-src 'none'/);
    expect(copy.contentDocument?.readyState).toBe("complete");
  });
  const page = copy.contentDocument!;
  expect(page.querySelector("link, iframe, [srcset], [action], img[src]")).toBeNull();
  await vi.waitFor(() => expect([...page.images].every((image) => image.complete)).toBe(true));
  page.querySelector("button")!.click();
  const { hits204 } = (await (await fetch("/__test-panel/hits")).json()) as { hits204: number };
  expect(hits204).toBe(0);
});

it("a panel opened with Tab presses nothing by itself", async () => {
  await using reply = await openReplyWithPanel({ html: DAYS + PICKS, still: DAYS });
  await reply.screen.getByRole("button", { name: "Before" }).click();
  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => expect(livePanel()).not.toBeNull());
  await panelPage("Schedule").getByRole("button", { name: "Monday" }).click();
  await vi.waitFor(() => expect(reply.onFill.mock.calls).toEqual([["Monday"]]));
});
