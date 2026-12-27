import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { rememberedComposerPanelFillAtom } from "@t3tools/client-runtime/state/composer-panel";
import {
  MAIL_REPLY_MAX_CHARS,
  MailDetail,
  MailId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { clearSentMailDraft, readMailDraft } from "~/components/mailbox/mailDraft";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { DAY_AND_TIME, livePanel, openPanel } from "../../test/composerPanel";
import { act, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies the Markdown selected in a thread pop-out", async () => {
  const thread = threadWithHistory("copy-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it("a sent message keeps its prompt in the saved draft until its file finishes uploading", async () => {
  const thread = threadWithHistory("thread-56383", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  const files = new DataTransfer();
  files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByText("build.log").first()).toBeVisible();

  await userEvent.click(editor);
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending…").first()).toBeVisible();

  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  expect(readComposerDraftPrompt(threadRef)).toBe("");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${beta.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("a composer panel only fills the thread draft and leaves quick actions alone", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await import("~/index.css");
  const history = threadWithHistory("schedule-panel", 1);
  const runId = history.runs[0]!.id;
  const thread = {
    ...history,
    composerPanel: {
      runId,
      panel: { title: "Schedule", height: 160, page: { attachmentId: "schedule" } },
    },
    quickActions: { runId, actions: [{ id: "skip", label: "Skip this run" }] },
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>
    <button onclick="window.t3Fill('Run tonight', null)">Tonight</button>
    <button onclick="window.t3Fill('Run Monday')">Monday</button>
    ${DAY_AND_TIME}
    <script>window.t3Fill('On load'); document.querySelector('button').click()</script>
  </body></html>`,
    { composerPanel: true },
  );
  const { url: panelPath } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const panelUrl = new URL(panelPath, window.location.href).href;
  let addresses = 0;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () => {
    addresses += 1;
    return Effect.succeed({ relativeUrl: panelUrl, expiresAt: 4102444800000 });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByRole("button", { name: "Skip this run" })).toBeVisible();
  expect(editor.element().textContent).toBe("");
  await editor.click();
  await insertText("Keep it under $100.");
  expect(livePanel()).toBeNull();
  const addressesBeforeOpening = addresses;
  vi.setSystemTime(4102444800000 - 60_000);
  let picker = await openPanel("Schedule");
  await vi.waitFor(() => expect(livePanel()).not.toBeNull());
  vi.useRealTimers();
  expect(addresses).toBe(addressesBeforeOpening + 1);
  await picker.getByRole("button", { name: "Tonight" }).click();
  const draft = () => readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  await vi.waitFor(() => expect(draft()).toBe("Keep it under $100.\n\nRun tonight"));
  await picker.getByRole("button", { name: "Monday" }).click();
  await vi.waitFor(() => expect(draft()).toBe("Keep it under $100.\n\nRun Monday"));
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Run Monday"));
  await editor.click();
  expect(livePanel()).toBeNull();
  picker = await openPanel("Schedule");
  await picker.getByRole("button", { name: "Tonight" }).click();
  await vi.waitFor(() => expect(draft()).toBe("Keep it under $100.\n\nRun tonight"));
  await expect.element(page.getByText("Replaced: Run Monday")).toBeVisible();
  await picker.getByRole("button", { name: "Friday" }).click();
  await vi.waitFor(() => expect(draft()).toBe("Keep it under $100.\n\nFriday"));
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  expect(draft()).toBe("Keep it under $100.\n\nRun Monday\n\nFriday");
  await expect.element(page.getByText("Replaced: Run Monday")).not.toBeInTheDocument();

  await (await openPanel("Schedule")).getByRole("button", { name: "09:00" }).click();
  await vi.waitFor(() =>
    expect(draft()).toBe("Keep it under $100.\n\nRun Monday\n\nFriday at 09:00"),
  );
  expect(page.getByText(/^Replaced:/).query()).toBeNull();
  await editor.click();
  await insertText(" please");
  await (await openPanel("Schedule")).getByRole("button", { name: "09:00" }).click();
  await vi.waitFor(() => expect(draft()).toMatch(/ please[^]*\n\nFriday at 09:00$/));
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(0);
  await page.viewport(800, 420);
  await vi.waitFor(() =>
    expect(livePanel()?.getBoundingClientRect().height).toBeLessThanOrEqual(147),
  );
  await expect.element(editor).toBeVisible();
});

const decodeMailDetail = Schema.decodeSync(MailDetail);

it("a composer panel in an open mail only fills the visible reply", async () => {
  await import("~/index.css");
  const id = MailId.make("11a56abc-beae-4d79-94c2-15042d2be050");
  const ref = { environmentId: ENVIRONMENT_ID, mailId: id };
  const at = "2026-12-25T00:00:00.000Z";
  const panel = { title: "Schedule", height: 120, page: { file: "slot.html" } };
  const actions = [{ id: "skip", label: "Skip this run" }];
  const mail = decodeMailDetail({
    id,
    revision: 1,
    kind: "decision",
    title: "Run time",
    originalTitle: "Run time",
    written: null,
    origin: {
      arrivedOver: { via: "this_machine", machine: "Office" },
      claimed: {
        environmentId: ENVIRONMENT_ID,
        machine: "Office",
        origin: "internal",
        thread: { threadId: "thread:1", title: "Release" },
      },
    },
    sentAt: at,
    queuedAt: at,
    status: { state: "open" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    questions: [],
    combined: [],
    actions,
    panel: { ...panel, seq: 1 },
    predictions: {},
    draft: null,
    messages: [
      {
        id,
        seq: 1,
        at,
        by: "agent",
        body: "When should I run it?",
        actions,
        panel,
        files: [
          {
            name: panel.page.file,
            sha256: "a".repeat(64),
            bytes: 320,
            mimeType: "text/html",
            state: "here",
            page: { title: panel.title, height: panel.height },
          },
        ],
      },
    ],
    about: [],
    closing: null,
  });
  using _environment = installFakeEnvironment([], { mailbox: true });
  using _mailbox = answerRpc(WS_METHODS.mailboxSubscribe, () =>
    Stream.make({
      now: at,
      mails: [mail],
      newIcons: {},
      counts: { open: 1, incoming: 0 },
      closedRevision: 0,
      stuck: [],
    }).pipe(Stream.concat(Stream.never)),
  );
  using _read = answerRpc(WS_METHODS.mailboxGet, () => Effect.succeed(mail));
  const reply = vi.fn(() => Effect.never);
  using _send = answerRpc(WS_METHODS.mailboxReply, reply);
  using _save = answerRpc(WS_METHODS.mailboxSaveDraft, () =>
    Effect.succeed({ outcome: "saved", draft: null }),
  );
  using _draft = { [Symbol.dispose]: () => clearSentMailDraft(ref, mail) };
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>
    <button onclick="window.t3Fill('Monday');parent.postMessage({method:'send'},'*')">Monday</button>
    <button onclick="window.t3Fill('Tuesday')">Tuesday</button>
    ${DAY_AND_TIME}
    <script>window.t3Fill('On load'); document.querySelector('button').click()</script>
  </body></html>`,
    { composerPanel: true },
  );
  const { url: panelPath } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const panelUrl = new URL(panelPath, window.location.href).href;
  let isAway = true;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    isAway
      ? Effect.fail(new LaunchRefused())
      : Effect.succeed({ relativeUrl: panelUrl, expiresAt: 4102444800000 }),
  );
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt: at });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/mailbox/${id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByRole("textbox", { name: /Reply to/ });
  await expect.element(page.getByRole("button", { name: "Skip this run" })).toBeVisible();
  expect(document.body.innerText).not.toContain("slot.html");
  await expect.element(editor).toHaveValue("");
  await expect.element(page.getByText("Unable to load Schedule")).toBeVisible();
  isAway = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await editor.fill("Keep the backup.");
  await (await openPanel("Schedule")).getByRole("button", { name: "Monday" }).click();
  await expect.element(editor).toHaveValue("Keep the backup.\n\nMonday");
  await editor.click();
  await editor.fill("Keep the backup.\n\nMonday after 9");
  expect(livePanel()).toBeNull();
  await (await openPanel("Schedule")).getByRole("button", { name: "Tuesday" }).click();
  await expect.element(editor).toHaveValue("Keep the backup.\n\nMonday after 9\n\nTuesday");
  await editor.click();
  await (await openPanel("Schedule")).getByRole("button", { name: "Friday" }).click();
  await expect.element(editor).toHaveValue("Keep the backup.\n\nMonday after 9\n\nFriday");
  await editor.click();
  await editor.fill("Keep the backup.\n\nFriday");
  await (await openPanel("Schedule")).getByRole("button", { name: "09:00" }).click();
  await expect.element(editor).toHaveValue("Keep the backup.\n\nFriday at 09:00");
  expect(readMailDraft(ref)).toEqual({
    text: "Keep the backup.\n\nFriday at 09:00",
    answers: {},
    comments: [],
    files: [],
  });
  expect(reply).not.toHaveBeenCalled();
});

const COMPREHENSIVE_PANEL_FILL = [
  "Intro paragraph with **boldWord**, *italicWord*, ~~strikeWord~~, and `inlineCodeWord`.",
  "# headingWord",
  "> quoteWord",
  "---",
  "- bulletWord",
  "2. orderedWord",
  "- [x] taskWord",
  "```ts hiddenTailOne hiddenTailTwo",
  "const backtickBody = 1;",
  "```",
  "~~~customlang hiddenThird",
  "customBody();",
  "~~~",
  "~~~overlonglanguageword",
  "tildeBody();",
  "~~~",
  "   ~~~",
  "```text hiddenIndentedOne",
  "indentedBodyOne();",
  "```",
  "Plan:",
  " ```",
  "~~~text hiddenIndentedTwo",
  "indentedBodyTwo();",
  "~~~",
  "$$",
  "```",
  "$$",
  "```text hiddenFormulaTail",
  "formulaBody();",
  "```",
  "def f():",
  "    if x:",
  "        return 1",
  "Budget is $20 ($75 max) with `npm i @scope/pkg`, `cd /tmp`, and `echo $HOME`.",
  "```sh",
  "npm i @scope/pkg",
  "cd /tmp",
  "echo $HOME",
  "```",
  "See [PR 12](https://example.com/pr/12) and ![chartAlt](https://example.com/chart.png).",
  "<!-- htmlCommentWord --> <span>htmlTagWord</span> $mathWord$",
  "Run npm i @scope/pkg with @Injectable() and handlers[0](event).",
  "Assign to @sam, run $review, and try /compact.",
  "Ask about t3-citation: and t3-context: links.",
  "\uFE0F",
  "\uFE0E",
  "\u2800",
  "gapLeft\u00A0\u00A0\u00A0\u00A0gapRight brailleLeft\u2800\u2800\u2800brailleRight cjkLeft\u3000\u3000\u3000cjkRight",
  "EndMarkerWord",
].join("\n");

function wordsFromSentFill(
  text: string,
  options?: { readonly knownFenceLabels?: Readonly<Record<string, string>> },
): ReadonlyArray<string> {
  return text
    .replaceAll("\u2060", "")
    .split("\n")
    .flatMap((line) => {
      if (line === "---") return [];
      const fence = /^(?:`{3,}|~{3,})([A-Za-z0-9_+#.-]+)$/.exec(line);
      if (fence && options?.knownFenceLabels?.[fence[1]!]) {
        return [options.knownFenceLabels[fence[1]!]!];
      }
      const body = line.replace(/^(?:\d+\.\s+|-\s+\[x\]\s+)/, "");
      return body.match(/[A-Za-z0-9]+/g) ?? [];
    });
}

it("a composer panel fill stays plain text, handles refusals, and scrolls to the end", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await import("~/index.css");
  const history = threadWithHistory("panel-plain-fill", 1);
  const runId = history.runs[0]!.id;
  const thread = {
    ...history,
    composerPanel: {
      runId,
      panel: { title: "Picker", height: 180, page: { attachmentId: "picker" } },
    },
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const fills = {
    quote:
      "[Assistant quote](t3-citation://v1/env/t/m?text=ok&start=0&end=2&prefix=&suffix=&comment=extra)",
    context: "[Release](t3-context://v1/thread/thread_1)",
    markdownLink: "[notes.md](dir/notes.md) ",
    secret:
      "API_KEY (saved in `/tmp/secrets/files/0123456789abcdef0123456789abcdef`; read it inside commands and never print it)",
    kim: "Assign to Kim",
    shortOk: "Short ok",
    sam: "Assign to @sam",
    quotedMention: '@"dir/two lines\nsecond line.md" ',
    bareMention: "@notes.md ",
    codeAndLink:
      "npm i @scope/pkg, @Injectable(), handlers[0](event), see [PR 12](https://example.com/pr/12)",
    schemeProse: "Ask about t3-citation: and t3-context: links",
    long: [
      "\u2800",
      "Line 1: ops@acme.com",
      "   ",
      "\t",
      "\u00A0",
      "\u3000",
      "\u2800",
      "\u180E",
      "\uFE0F",
      ...Array.from({ length: 24 }, (_, index) => `Line ${index + 2}: Meet @ 3pm`),
      "Final line: deploy tonight",
      "\u2800",
    ].join("\n"),
  };
  const expectedLong = [
    "Line 1: ops@acme.com",
    "",
    ...Array.from({ length: 24 }, (_, index) => `Line ${index + 2}: Meet @\u2060 3pm`),
    "Final line: deploy tonight",
  ].join("\n");
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>
      <button type="button" data-fill="quote">Quote</button>
      <button type="button" data-fill="context">Context</button>
      <button type="button" data-fill="markdownLink">Link</button>
      <button type="button" data-fill="secret">Secret</button>
      <button type="button" data-fill="kim">Kim</button>
      <button type="button" data-fill="shortOk">Short</button>
      <button type="button" data-fill="sam">Sam</button>
      <button type="button" data-fill="quotedMention">Quoted</button>
      <button type="button" data-fill="bareMention">Mention</button>
      <button type="button" data-fill="codeAndLink">Code</button>
      <button type="button" data-fill="schemeProse">Scheme</button>
      <button type="button" data-fill="long">Long</button>
      <script>
        const fills = ${JSON.stringify(fills).replaceAll("<", "\\u003c")};
        document.addEventListener("click", (event) => {
          const key = event.target?.getAttribute?.("data-fill");
          if (key) {
            parent.parent.postMessage(
              { type: "test-panel-fill-result", key, result: window.t3Fill(fills[key]) },
              "*",
            );
          }
        });
      </script>
    </body></html>`,
    { composerPanel: true },
  );
  const fillResults: Array<{ readonly key: string; readonly result: unknown }> = [];
  const onFillResult = (event: MessageEvent) => {
    if (event.data?.type === "test-panel-fill-result" && typeof event.data.key === "string") {
      fillResults.push({ key: event.data.key, result: event.data.result });
    }
  };
  window.addEventListener("message", onFillResult);
  using _fillResults = {
    [Symbol.dispose]: () => window.removeEventListener("message", onFillResult),
  };
  const { url: panelPath } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const panelUrl = new URL(panelPath, window.location.href).href;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: panelUrl, expiresAt: 4102444800000 }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  const picker = await openPanel("Picker");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const draft = () => readComposerDraftPrompt(threadRef);
  const refusedNotice = page.getByText("That pick couldn't be added to the reply.", {
    exact: true,
  });

  for (const [label, key] of [
    ["Quote", "quote"],
    ["Context", "context"],
    ["Link", "markdownLink"],
    ["Secret", "secret"],
  ] as const) {
    await picker.getByRole("button", { name: label, exact: true }).click();
    await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key, result: false }));
    await expect.element(refusedNotice).toBeVisible();
    expect(draft()).toBe("");
    expect(editor.element().querySelectorAll('[contenteditable="false"]')).toHaveLength(0);
  }

  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key: "kim", result: true }));
  await vi.waitFor(() => expect(draft()).toBe("Assign to Kim"));
  await expect.element(refusedNotice).not.toBeInTheDocument();

  await picker.getByRole("button", { name: "Sam", exact: true }).click();
  await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key: "sam", result: true }));
  await vi.waitFor(() => expect(draft()).toBe("Assign to @\u2060sam"));
  expect(editor.element().querySelectorAll('[contenteditable="false"]')).toHaveLength(0);

  await picker.getByRole("button", { name: "Quoted", exact: true }).click();
  await vi.waitFor(() => expect(draft()).toBe('@\u2060"dir/two lines\nsecond line.md"'));
  expect(editor.element().querySelectorAll('[contenteditable="false"]')).toHaveLength(0);

  await picker.getByRole("button", { name: "Mention", exact: true }).click();
  await vi.waitFor(() => expect(draft()).toBe("@\u2060notes.md"));
  expect(editor.element().querySelectorAll('[contenteditable="false"]')).toHaveLength(0);

  await picker.getByRole("button", { name: "Code", exact: true }).click();
  await vi.waitFor(() =>
    expect(draft()).toBe(
      "npm i @\u2060scope/pkg, @\u2060Injectable(), handlers[0](event), see [PR 12](https://example.com/pr/12)",
    ),
  );
  expect(editor.element().querySelectorAll('[contenteditable="false"]')).toHaveLength(0);

  await picker.getByRole("button", { name: "Scheme", exact: true }).click();
  await vi.waitFor(() => expect(draft()).toBe("Ask about t3-citation: and t3-context: links"));

  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await vi.waitFor(() => expect(draft()).toBe("Assign to Kim"));
  await picker.getByRole("button", { name: "Link", exact: true }).click();
  await vi.waitFor(() =>
    expect(fillResults.at(-1)).toEqual({ key: "markdownLink", result: false }),
  );
  await vi.waitFor(() => expect(draft()).toBe(""));
  await expect.element(refusedNotice).toBeVisible();

  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await vi.waitFor(() => expect(draft()).toBe("Assign to Kim"));
  await expect.element(refusedNotice).not.toBeInTheDocument();
  useComposerDraftStore.getState().setPrompt(threadRef, "Assign to Kim please");
  await vi.waitFor(() => expect(draft()).toBe("Assign to Kim please"));
  await picker.getByRole("button", { name: "Link", exact: true }).click();
  await expect.element(refusedNotice).toBeVisible();
  expect(draft()).toBe("Assign to Kim please");

  useComposerDraftStore.getState().setPrompt(threadRef, "");
  await vi.waitFor(() => expect(draft()).toBe(""));
  await picker.getByRole("button", { name: "Long", exact: true }).click();
  await vi.waitFor(() => expect(draft()).toBe(expectedLong));
  const editorEl = editor.element() as HTMLElement;
  await vi.waitFor(() => {
    expect(editorEl.scrollHeight).toBeGreaterThan(editorEl.clientHeight);
    expect(editorEl.scrollTop + editorEl.clientHeight).toBeGreaterThanOrEqual(
      editorEl.scrollHeight - 4,
    );
  });
  expect(document.activeElement).not.toBe(editorEl);
  expect(editorEl.querySelectorAll('[contenteditable="false"]')).toHaveLength(0);
  const shown = Array.from(editorEl.querySelectorAll("p"), (p) => p.textContent ?? "").join("\n");
  expect(shown).toBe(expectedLong);

  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", threadId: thread.id, text: shown }),
    ),
  );
});

it("every word sent by a thread composer panel fill is visible on screen", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await import("~/index.css");
  const history = threadWithHistory("panel-visible-words", 1);
  const runId = history.runs[0]!.id;
  const thread = {
    ...history,
    composerPanel: {
      runId,
      panel: { title: "Markdown picker", height: 140, page: { attachmentId: "md-picker" } },
    },
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>
      <button type="button" id="fill">Fill</button>
      <script>
        const payload = ${JSON.stringify(COMPREHENSIVE_PANEL_FILL).replaceAll("<", "\\u003c")};
        document.getElementById("fill").addEventListener("click", () => window.t3Fill(payload));
      </script>
    </body></html>`,
    { composerPanel: true },
  );
  const { url: panelPath } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const panelUrl = new URL(panelPath, window.location.href).href;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: panelUrl, expiresAt: 4102444800000 }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  const picker = await openPanel("Markdown picker");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);

  await picker.getByRole("button", { name: "Fill", exact: true }).click();
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toContain("EndMarkerWord"));

  const editorEl = editor.element() as HTMLElement;
  expect(
    editorEl.querySelectorAll(
      '[contenteditable="false"]:not(hr):not(label):not(.chat-markdown-codeblock-header)',
    ),
  ).toHaveLength(0);
  expect(
    editorEl.querySelectorAll(
      "[data-composer-mention-chip], [data-composer-mention], [data-composer-skill], [data-composer-model], [data-composer-citation-chip], [data-composer-citation], [data-composer-context-reference]",
    ),
  ).toHaveLength(0);
  expect(editorEl.querySelector("hr")).not.toBeNull();
  expect(editorEl.querySelector('li[data-marker="2."]')).not.toBeNull();
  const checkbox = editorEl.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(checkbox?.checked).toBe(true);
  for (const el of editorEl.querySelectorAll<HTMLElement>("button, .truncate")) {
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 1);
  }
  const renderedText = editorEl.innerText.replaceAll("\u2060", "");

  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", threadId: thread.id }),
    ),
  );
  const dispatched = dispatchedCommands().find(
    (command): command is Extract<typeof command, { type: "message.dispatch" }> =>
      command.type === "message.dispatch" && command.threadId === thread.id,
  )!;
  expect(dispatched.text).toContain("```ts\nconst backtickBody = 1;");
  expect(dispatched.text).toContain("~~~customlang\ncustomBody();");
  expect(dispatched.text).toContain("   ~~~\n```text\nindentedBodyOne();\n```");
  expect(dispatched.text).toContain("Plan:\n ```\n~~~text\nindentedBodyTwo();\n~~~");
  expect(dispatched.text).toContain("$$\n```\n$$\n```text\nformulaBody();\n```");
  expect(dispatched.text).toContain("def f():\n    if x:\n        return 1");
  expect(dispatched.text).toContain(
    "Budget is $20 ($75 max) with `npm i @scope/pkg`, `cd /tmp`, and `echo $HOME`.",
  );
  expect(dispatched.text).toContain("```sh\nnpm i @scope/pkg\ncd /tmp\necho $HOME\n```");
  expect(dispatched.text).not.toContain("hiddenTailOne");
  expect(dispatched.text).not.toContain("hiddenTailTwo");
  expect(dispatched.text).not.toContain("hiddenThird");
  expect(dispatched.text).not.toContain("hiddenIndentedOne");
  expect(dispatched.text).not.toContain("hiddenIndentedTwo");
  expect(dispatched.text).not.toContain("hiddenFormulaTail");
  expect(dispatched.text).not.toContain("overlonglanguageword");
  expect(dispatched.text).toContain("gapLeft gapRight brailleLeft brailleRight cjkLeft cjkRight");
  for (const word of wordsFromSentFill(dispatched.text, {
    knownFenceLabels: { ts: "TypeScript", sh: "Bash", text: "Plain text" },
  })) {
    expect(renderedText).toContain(word);
  }
});

async function answerPanelPage(picks: ReadonlyArray<string>): Promise<Disposable> {
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>${picks
      .map((pick) => `<button onclick="window.t3Fill('${pick}')">${pick}</button>`)
      .join("")}</body></html>`,
    { composerPanel: true },
  );
  const { url } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const relativeUrl = new URL(url, window.location.href).href;
  return answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl, expiresAt: 4102444800000 }),
  );
}

it("a thread panel's new pick replaces its last one after leaving and after a send that came back", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await import("~/index.css");
  const panelThread = (id: string, title: string) => {
    const history = threadWithHistory(id, 1);
    return {
      ...history,
      composerPanel: {
        runId: history.runs[0]!.id,
        panel: { title, height: 120, page: { attachmentId: `${id}-options` } },
      },
    };
  };
  const thread = panelThread("panel-memory", "Options");
  const elsewhere = panelThread("panel-memory-elsewhere", "Other options");
  using _environment = installFakeEnvironment([thread, elsewhere], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  using _asset = await answerPanelPage(["Approve Option B", "Approve Option C"]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const pick = async (panel: string, option: string) => {
    await (await openPanel(panel)).getByRole("button", { name: option }).click();
  };
  const draftIn = ({ id }: { readonly id: ThreadId }) =>
    readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, id));
  const draft = () => draftIn(thread);
  await pick("Options", "Approve Option B");
  await vi.waitFor(() => expect(draft()).toBe("Approve Option B"));

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${elsewhere.id}` });
  await pick("Other options", "Approve Option B");
  await vi.waitFor(() => expect(draftIn(elsewhere)).toBe("Approve Option B"));
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await pick("Options", "Approve Option C");
  await vi.waitFor(() => expect(draft()).toBe("Approve Option C"));

  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "Approve Option C" }),
    ),
  );
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${elsewhere.id}` });
  await pick("Other options", "Approve Option C");
  await vi.waitFor(() => expect(draftIn(elsewhere)).toBe("Approve Option C"));
  await rejectPendingCommand("Sending is paused.");
  await vi.waitFor(() => expect(draft()).toBe("Approve Option C"));
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await pick("Options", "Approve Option B");
  await vi.waitFor(() => expect(draft()).toBe("Approve Option B"));
});

it("deleting a side chat closes its tab and forgets its panel pick", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1400, 900);
  await import("~/index.css");
  const parent = threadWithHistory("panel-side-parent", 1);
  const history = threadWithHistory("panel-side-chat", 1);
  const runId = history.runs[0]!.id;
  const sideChat = {
    ...history,
    sideChatOf: parent.id,
    composerPanel: {
      runId,
      panel: { title: "Side options", height: 120, page: { attachmentId: "side-options" } },
    },
  };
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  using _asset = await answerPanelPage(["Approve Option B"]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    confirmThreadDelete: false,
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  await act(() =>
    useRightPanelStore
      .getState()
      .openThread(scopeThreadRef(ENVIRONMENT_ID, parent.id), sideChat.id),
  );
  const rememberedPick = () =>
    appAtomRegistry.get(
      rememberedComposerPanelFillAtom({
        owner: { environmentId: ENVIRONMENT_ID, id: sideChat.id },
        panel: `${runId}:side-options`,
      }),
    );
  await (await openPanel("Side options")).getByRole("button", { name: "Approve Option B" }).click();
  await vi.waitFor(() => expect(rememberedPick()).not.toBeNull());

  await page.getByRole("button", { name: "Delete side chat", exact: true }).click();

  await expect.element(page.getByTestId("side-thread-pane")).not.toBeInTheDocument();
  expect(dispatchedCommands()).toContainEqual(
    expect.objectContaining({ type: "thread.delete", threadId: sideChat.id }),
  );
  expect(rememberedPick()).toBeNull();
});

it("a mail panel's new pick replaces its last one after Undo and after another mail with a panel", async () => {
  await import("~/index.css");
  const at = "2026-12-25T00:00:00.000Z";
  const panelMail = (id: string, title: string) => {
    const panel = { title: `${title} options`, height: 120, page: { file: "options.html" } };
    return decodeMailDetail({
      id,
      revision: 1,
      kind: "decision",
      title,
      originalTitle: title,
      written: null,
      origin: {
        arrivedOver: { via: "this_machine", machine: "Office" },
        claimed: {
          environmentId: ENVIRONMENT_ID,
          machine: "Office",
          origin: "internal",
          thread: { threadId: "thread:1", title: "Release" },
        },
      },
      sentAt: at,
      queuedAt: at,
      status: { state: "open" },
      opened: true,
      questionCount: 0,
      fileCount: 0,
      questions: [],
      combined: [],
      actions: [],
      panel: { ...panel, seq: 1 },
      predictions: {},
      draft: null,
      messages: [
        {
          id,
          seq: 1,
          at,
          by: "agent",
          body: "Which option?",
          actions: [],
          panel,
          files: [
            {
              name: panel.page.file,
              sha256: "c".repeat(64),
              bytes: 320,
              mimeType: "text/html",
              state: "here",
              page: { title: panel.title, height: panel.height },
            },
          ],
        },
      ],
      about: [],
      closing: null,
    });
  };
  const release = panelMail("33b67bcd-cfbf-4e80-a5d3-26153e3cf161", "Release");
  const budget = panelMail("44b67bcd-cfbf-4e80-a5d3-26153e3cf161", "Budget");
  const mails = [release, budget];
  const refOf = ({ id }: MailDetail) => ({ environmentId: ENVIRONMENT_ID, mailId: id });
  const textOf = (mail: MailDetail) => readMailDraft(refOf(mail)).text;
  using _environment = installFakeEnvironment([], { mailbox: true });
  using _mailbox = answerRpc(WS_METHODS.mailboxSubscribe, () =>
    Stream.make({
      now: at,
      mails,
      newIcons: {},
      counts: { open: 2, incoming: 0 },
      closedRevision: 0,
      stuck: [],
    }).pipe(Stream.concat(Stream.never)),
  );
  using _read = answerRpc(WS_METHODS.mailboxGet, ({ mailId }: { mailId: MailId }) =>
    Effect.succeed(mails.find(({ id }) => id === mailId)),
  );
  using _send = answerRpc(WS_METHODS.mailboxReply, () =>
    Effect.succeed({ now: at, undoUntil: "2026-12-25T00:01:00.000Z" }),
  );
  using _undo = answerRpc(WS_METHODS.mailboxUndo, () => Effect.void);
  using _save = answerRpc(WS_METHODS.mailboxSaveDraft, () =>
    Effect.succeed({ outcome: "saved", draft: null }),
  );
  using _drafts = {
    [Symbol.dispose]: () => mails.forEach((mail) => clearSentMailDraft(refOf(mail), mail)),
  };
  using _asset = await answerPanelPage(["Approve Option B", "Approve Option C"]);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt: at });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/mailbox/${release.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const pick = async (mail: MailDetail, option: string) => {
    await (await openPanel(`${mail.title} options`)).getByRole("button", { name: option }).click();
  };

  await pick(release, "Approve Option B");
  await vi.waitFor(() => expect(textOf(release)).toBe("Approve Option B"));
  await router.navigate({ to: "/mailbox/$mailId", params: { mailId: budget.id } });
  await pick(budget, "Approve Option B");
  await vi.waitFor(() => expect(textOf(budget)).toBe("Approve Option B"));
  await router.navigate({ to: "/mailbox/$mailId", params: { mailId: release.id } });
  await pick(release, "Approve Option C");
  await vi.waitFor(() => expect(textOf(release)).toBe("Approve Option C"));
  expect(textOf(budget)).toBe("Approve Option B");

  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.element(page.getByText('Sent "Approve Option C"').first()).toBeVisible();
  await vi.waitFor(() => expect(textOf(release)).toBe(""));
  await page.getByRole("button", { name: "Undo", exact: true }).first().click();
  await vi.waitFor(() => expect(textOf(release)).toBe("Approve Option C"));
  await router.navigate({ to: "/mailbox/$mailId", params: { mailId: release.id } });
  await pick(release, "Approve Option B");
  await vi.waitFor(() => expect(textOf(release)).toBe("Approve Option B"));
  await expect
    .element(page.getByRole("textbox", { name: /Reply to/ }))
    .toHaveValue("Approve Option B");
});

it("a composer panel fill in an open mail stays plain text, handles refusals, and scrolls to the end", async () => {
  await import("~/index.css");
  const id = MailId.make("22b67bcd-cfbf-4e80-a5d3-26153e3cf161");
  const ref = { environmentId: ENVIRONMENT_ID, mailId: id };
  const at = "2026-12-25T00:00:00.000Z";
  const panel = { title: "Picker", height: 140, page: { file: "picker.html" } };
  const mail = decodeMailDetail({
    id,
    revision: 1,
    kind: "decision",
    title: "Run time",
    originalTitle: "Run time",
    written: null,
    origin: {
      arrivedOver: { via: "this_machine", machine: "Office" },
      claimed: {
        environmentId: ENVIRONMENT_ID,
        machine: "Office",
        origin: "internal",
        thread: { threadId: "thread:1", title: "Release" },
      },
    },
    sentAt: at,
    queuedAt: at,
    status: { state: "open" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    questions: [],
    combined: [],
    actions: [],
    panel: { ...panel, seq: 1 },
    predictions: {},
    draft: null,
    messages: [
      {
        id,
        seq: 1,
        at,
        by: "agent",
        body: "When should I run it?",
        actions: [],
        panel,
        files: [
          {
            name: panel.page.file,
            sha256: "b".repeat(64),
            bytes: 320,
            mimeType: "text/html",
            state: "here",
            page: { title: panel.title, height: panel.height },
          },
        ],
      },
    ],
    about: [],
    closing: null,
  });
  using _environment = installFakeEnvironment([], { mailbox: true });
  using _mailbox = answerRpc(WS_METHODS.mailboxSubscribe, () =>
    Stream.make({
      now: at,
      mails: [mail],
      newIcons: {},
      counts: { open: 1, incoming: 0 },
      closedRevision: 0,
      stuck: [],
    }).pipe(Stream.concat(Stream.never)),
  );
  using _read = answerRpc(WS_METHODS.mailboxGet, () => Effect.succeed(mail));
  const sentReplies: Array<string> = [];
  using _send = answerRpc(WS_METHODS.mailboxReply, (input: unknown) => {
    const entry = (input as { mails: ReadonlyArray<{ reply: { text?: string } }> }).mails[0];
    if (typeof entry?.reply.text === "string") sentReplies.push(entry.reply.text);
    return Effect.never;
  });
  using _save = answerRpc(WS_METHODS.mailboxSaveDraft, () =>
    Effect.succeed({ outcome: "saved", draft: null }),
  );
  using _draft = { [Symbol.dispose]: () => clearSentMailDraft(ref, mail) };
  const fills = {
    quote:
      "[Assistant quote](t3-citation://v1/env/t/m?text=ok&start=0&end=2&prefix=&suffix=&comment=extra)",
    context: "[Release](t3-context://v1/thread/thread_1)",
    markdownLink: "[notes.md](dir/notes.md) ",
    kim: "Assign to Kim",
    shortOk: "Short ok",
    sam: "Assign to @sam",
    codeAndLink: "npm i @scope/pkg, handlers[0](event), see [PR 12](https://example.com/pr/12)",
    long: [
      "\u2800",
      "Line 1: ops@acme.com",
      "   ",
      "\u00A0",
      "\u3000",
      "\u2800",
      "\uFE0F",
      ...Array.from({ length: 24 }, (_, index) => `Line ${index + 2}: Meet @ 3pm`),
      "Final mail line: Monday at 9",
      "\u2800",
    ].join("\n"),
  };
  const expectedLong = [
    "Line 1: ops@acme.com",
    "",
    ...Array.from({ length: 24 }, (_, index) => `Line ${index + 2}: Meet @\u2060 3pm`),
    "Final mail line: Monday at 9",
  ].join("\n");
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>
      <button type="button" data-fill="quote">Quote</button>
      <button type="button" data-fill="context">Context</button>
      <button type="button" data-fill="markdownLink">Link</button>
      <button type="button" data-fill="kim">Kim</button>
      <button type="button" data-fill="shortOk">Short</button>
      <button type="button" data-fill="sam">Sam</button>
      <button type="button" data-fill="codeAndLink">Code</button>
      <button type="button" data-fill="long">Long</button>
      <script>
        const fills = ${JSON.stringify(fills).replaceAll("<", "\\u003c")};
        document.addEventListener("click", (event) => {
          const key = event.target?.getAttribute?.("data-fill");
          if (key) {
            parent.parent.postMessage(
              { type: "test-panel-fill-result", key, result: window.t3Fill(fills[key]) },
              "*",
            );
          }
        });
      </script>
    </body></html>`,
    { composerPanel: true },
  );
  const fillResults: Array<{ readonly key: string; readonly result: unknown }> = [];
  const onFillResult = (event: MessageEvent) => {
    if (event.data?.type === "test-panel-fill-result" && typeof event.data.key === "string") {
      fillResults.push({ key: event.data.key, result: event.data.result });
    }
  };
  window.addEventListener("message", onFillResult);
  using _fillResults = {
    [Symbol.dispose]: () => window.removeEventListener("message", onFillResult),
  };
  const { url: panelPath } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const panelUrl = new URL(panelPath, window.location.href).href;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: panelUrl, expiresAt: 4102444800000 }),
  );
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt: at });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/mailbox/${id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByRole("textbox", { name: /Reply to/ });
  let picker = await openPanel("Picker");
  const refusedNotice = page.getByText("That pick couldn't be added to the reply.", {
    exact: true,
  });

  for (const [label, key] of [
    ["Quote", "quote"],
    ["Context", "context"],
    ["Link", "markdownLink"],
  ] as const) {
    await picker.getByRole("button", { name: label, exact: true }).click();
    await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key, result: false }));
    await expect.element(refusedNotice).toBeVisible();
    await expect.element(editor).toHaveValue("");
  }

  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key: "kim", result: true }));
  await expect.element(editor).toHaveValue("Assign to Kim");
  await expect.element(refusedNotice).not.toBeInTheDocument();

  await picker.getByRole("button", { name: "Sam", exact: true }).click();
  await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key: "sam", result: true }));
  await expect.element(editor).toHaveValue("Assign to @\u2060sam");

  await picker.getByRole("button", { name: "Code", exact: true }).click();
  await expect
    .element(editor)
    .toHaveValue(
      "npm i @\u2060scope/pkg, handlers[0](event), see [PR 12](https://example.com/pr/12)",
    );

  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await expect.element(editor).toHaveValue("Assign to Kim");
  await picker.getByRole("button", { name: "Link", exact: true }).click();
  await vi.waitFor(() =>
    expect(fillResults.at(-1)).toEqual({ key: "markdownLink", result: false }),
  );
  await expect.element(editor).toHaveValue("");
  await expect.element(refusedNotice).toBeVisible();

  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await expect.element(editor).toHaveValue("Assign to Kim");
  await userEvent.click(editor);
  await userEvent.type(editor, " please");
  await expect.element(editor).toHaveValue("Assign to Kim please");
  picker = await openPanel("Picker");
  await picker.getByRole("button", { name: "Link", exact: true }).click();
  await expect.element(refusedNotice).toBeVisible();
  await expect.element(editor).toHaveValue("Assign to Kim please");

  const nearLimit = "a".repeat(MAIL_REPLY_MAX_CHARS - 10);
  await editor.click();
  await editor.fill(nearLimit);
  await expect.element(editor).toHaveValue(nearLimit);
  picker = await openPanel("Picker");
  await picker.getByRole("button", { name: "Kim", exact: true }).click();
  await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key: "kim", result: false }));
  await expect.element(refusedNotice).toBeVisible();
  await expect.element(editor).toHaveValue(nearLimit);

  await picker.getByRole("button", { name: "Short", exact: true }).click();
  await vi.waitFor(() => expect(fillResults.at(-1)).toEqual({ key: "shortOk", result: true }));
  await expect.element(refusedNotice).not.toBeInTheDocument();
  await expect.element(editor).toHaveValue(`${nearLimit}\n\nShort ok`);

  await editor.click();
  await userEvent.clear(editor);
  await expect.element(editor).toHaveValue("");
  picker = await openPanel("Picker");
  await picker.getByRole("button", { name: "Long", exact: true }).click();
  await expect.element(editor).toHaveValue(expectedLong);
  const textarea = editor.element() as HTMLTextAreaElement;
  await vi.waitFor(() => {
    expect(textarea.scrollHeight).toBeGreaterThan(textarea.clientHeight);
    expect(textarea.scrollTop + textarea.clientHeight).toBeGreaterThanOrEqual(
      textarea.scrollHeight - 4,
    );
  });
  expect(document.activeElement).not.toBe(textarea);
  const shown = textarea.value;
  expect(shown).toBe(expectedLong);

  await page.getByRole("button", { name: "Send", exact: true }).click();
  await vi.waitFor(() => expect(sentReplies).toEqual([shown]));
});

it("every word sent by a mail composer panel fill is visible on screen", async () => {
  await import("~/index.css");
  const id = MailId.make("22b67bcd-cfbf-4e80-a5d3-26153e3cf162");
  const ref = { environmentId: ENVIRONMENT_ID, mailId: id };
  const at = "2026-12-25T00:00:00.000Z";
  const panel = { title: "Mail markdown picker", height: 140, page: { file: "md-picker.html" } };
  const mail = decodeMailDetail({
    id,
    revision: 1,
    kind: "decision",
    title: "Check markdown",
    originalTitle: "Check markdown",
    written: null,
    origin: {
      arrivedOver: { via: "this_machine", machine: "Office" },
      claimed: {
        environmentId: ENVIRONMENT_ID,
        machine: "Office",
        origin: "internal",
        thread: { threadId: "thread:1", title: "Release" },
      },
    },
    sentAt: at,
    queuedAt: at,
    status: { state: "open" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    questions: [],
    combined: [],
    actions: [],
    panel: { ...panel, seq: 1 },
    predictions: {},
    draft: null,
    messages: [
      {
        id,
        seq: 1,
        at,
        by: "agent",
        body: "Pick an answer.",
        actions: [],
        panel,
        files: [
          {
            name: panel.page.file,
            sha256: "d".repeat(64),
            bytes: 320,
            mimeType: "text/html",
            state: "here",
            page: { title: panel.title, height: panel.height },
          },
        ],
      },
    ],
    about: [],
    closing: null,
  });
  using _environment = installFakeEnvironment([], { mailbox: true });
  using _mailbox = answerRpc(WS_METHODS.mailboxSubscribe, () =>
    Stream.make({
      now: at,
      mails: [mail],
      newIcons: {},
      counts: { open: 1, incoming: 0 },
      closedRevision: 0,
      stuck: [],
    }).pipe(Stream.concat(Stream.never)),
  );
  using _read = answerRpc(WS_METHODS.mailboxGet, () => Effect.succeed(mail));
  const sentReplies: Array<string> = [];
  using _send = answerRpc(WS_METHODS.mailboxReply, (input: unknown) => {
    const entry = (input as { mails: ReadonlyArray<{ reply: { text?: string } }> }).mails[0];
    if (typeof entry?.reply.text === "string") sentReplies.push(entry.reply.text);
    return Effect.never;
  });
  using _save = answerRpc(WS_METHODS.mailboxSaveDraft, () =>
    Effect.succeed({ outcome: "saved", draft: null }),
  );
  using _draft = { [Symbol.dispose]: () => clearSentMailDraft(ref, mail) };
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><body>
      <button type="button" id="fill">Fill</button>
      <script>
        const payload = ${JSON.stringify(COMPREHENSIVE_PANEL_FILL).replaceAll("<", "\\u003c")};
        document.getElementById("fill").addEventListener("click", () => window.t3Fill(payload));
      </script>
    </body></html>`,
    { composerPanel: true },
  );
  const { url: panelPath } = (await (
    await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    })
  ).json()) as { url: string };
  const panelUrl = new URL(panelPath, window.location.href).href;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: panelUrl, expiresAt: 4102444800000 }),
  );
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt: at });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/mailbox/${id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByRole("textbox", { name: /Reply to/ });
  const picker = await openPanel("Mail markdown picker");

  await picker.getByRole("button", { name: "Fill", exact: true }).click();
  const textarea = editor.element() as HTMLTextAreaElement;
  await vi.waitFor(() => expect(textarea.value).toContain("EndMarkerWord"));
  const shownText = textarea.value.replaceAll("\u2060", "");

  await page.getByRole("button", { name: "Send", exact: true }).click();
  await vi.waitFor(() => expect(sentReplies).toHaveLength(1));
  const sent = sentReplies[0]!;
  expect(sent).toBe(textarea.value);
  expect(sent).not.toContain("hiddenTailOne");
  expect(sent).not.toContain("hiddenTailTwo");
  expect(sent).not.toContain("hiddenThird");
  expect(sent).not.toContain("hiddenIndentedOne");
  expect(sent).not.toContain("hiddenIndentedTwo");
  expect(sent).not.toContain("hiddenFormulaTail");
  expect(sent).not.toContain("overlonglanguageword");
  expect(sent).toContain("def f():\n    if x:\n        return 1");
  expect(sent).toContain(
    "Budget is $20 ($75 max) with `npm i @scope/pkg`, `cd /tmp`, and `echo $HOME`.",
  );
  expect(sent).toContain("```sh\nnpm i @scope/pkg\ncd /tmp\necho $HOME\n```");
  expect(sent).toContain("gapLeft gapRight brailleLeft brailleRight cjkLeft cjkRight");
  for (const word of wordsFromSentFill(sent)) {
    expect(shownText).toContain(word);
  }
});
