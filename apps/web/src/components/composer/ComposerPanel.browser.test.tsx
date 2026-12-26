import { MailId, MailFileHash, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { resolveComposerPanelResource } from "@t3tools/client-runtime/state/composer-panel";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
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
