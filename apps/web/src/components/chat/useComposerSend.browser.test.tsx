import { MessageSigningFailedError } from "@t3tools/client-runtime/operations";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useImperativeHandle, type RefObject } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import {
  type ComposerImageAttachment,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { reviewCommentContextReference } from "../../lib/composerContextRecords";
import { buildFileReviewComment } from "../../reviewCommentContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { IMAGE_COMMENTS_DEBOUNCE_MS } from "../../imageComments";
import { ImageCommentsProvider } from "./imageComments/ImageCommentsContext";
import { draftSendState } from "./chatViewSend";
import { armFreshSession, disarmFreshSession, readFreshSessionArm } from "./freshSessionArms";
import type { ChatMessage } from "../../types";
import { toastManager } from "../ui/toast";
import {
  composerSigningNoticeAtom,
  openOverrideNotifyModal,
  pendingOverrideNotifyAtom,
  seededDesktopKeysStateAtom,
  seededIdentityOverridesAtom,
  seededOffersSignedMessagesAtom,
  setComposerReplacingMessage,
  setComposerSigningNotice,
} from "../../state/signedMessages";
import { useComposerSend } from "./useComposerSend";

type SendInput = Parameters<typeof useComposerSend>[0];
type HookResult = ReturnType<typeof useComposerSend>;
type TurnResult = AsyncResult.AsyncResult<void, Error>;
interface StartedTurn {
  readonly input: {
    readonly dispatchMode: string;
    readonly message: {
      readonly text: string;
      readonly attachments: ReadonlyArray<unknown>;
      readonly context?: { readonly records: ReadonlyArray<{ readonly contextId: string }> };
    };
  };
}

const mocks = vi.hoisted(() => ({
  startTurn: vi.fn<(value: StartedTurn) => Promise<TurnResult>>(),
}));

// A mock that leaves a name out breaks every module that imports it, so these keep the rest.
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => mocks.startTurn) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettingsHydrated: () => true,
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: () => new Map(),
}));
vi.mock(import("../../hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => async () => null) as never,
}));
vi.mock(import("../GitHubStarPrompt"), async (original) => ({
  ...(await original()),
  recordPromptSent: async () => {},
}));
vi.mock("./useMultipleModelSend", () => ({ useMultipleModelSend: () => async () => {} }));

const ENV = EnvironmentId.make("env-review-send");
const THREAD: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-1") };
// Where the composer writes while a queued message is being edited.
const QUEUED_EDIT = DraftId.make("queued-edit-draft");
const ROUTE_KEY = `${ENV}:${THREAD.threadId}`;
const TYPED = "half a thought";
const IMAGE = {
  type: "image",
  id: "pasted",
  name: "pasted.png",
  mimeType: "image/png",
  sizeBytes: 1,
  previewUrl: "data:image/png;base64,AAAA",
  file: new File(["x"], "pasted.png", { type: "image/png" }),
} satisfies ComposerImageAttachment;

function comment(id: string) {
  return buildFileReviewComment({
    id,
    filePath: "src/app.ts",
    startLine: 1,
    endLine: 1,
    text: `note ${id}`,
    contents: "const answer = 42;\n",
  });
}

const referenceOf = (id: string) =>
  formatInlineContextReference(reviewCommentContextReference(comment(id)));
const draft = () => useComposerDraftStore.getState().getComposerDraft(THREAD);

interface Scenario {
  readonly dispatchMode?: "auto" | "queue" | "steer";
  readonly phase?: SendInput["phase"];
  readonly editingQueuedMessage?: boolean;
  readonly questionOpen?: boolean;
  readonly approvalWaiting?: boolean;
}

function setup(scenario: Scenario = {}) {
  mocks.startTurn.mockReset();
  mocks.startTurn.mockResolvedValue(AsyncResult.success(undefined));
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const store = useComposerDraftStore.getState();
  store.setPrompt(THREAD, TYPED);
  store.addImage(THREAD, IMAGE);
  const optimistic: { messages: ChatMessage[] } = { messages: [] };
  const saveQueuedEdit = vi.fn(async () => {});
  const advanceQuestion = vi.fn();
  const respondToApproval = vi.fn(async () => {});
  const approvals = scenario.approvalWaiting
    ? [{ requestId: "approval-1", supportsFeedback: false }]
    : [];
  // Stands in for the composer: it reports the whole draft, as the real one does.
  const composer = {
    getSendContext: () => ({
      answeringPendingUserInput: scenario.questionOpen === true,
      shownPendingApprovalIds: approvals.map((approval) => approval.requestId),
      prompt: draft()?.prompt ?? "",
      images: draft()?.images ?? [],
      files: [],
      terminalContexts: [],
      previewAnnotations: [],
      reviewComments: draft()?.reviewComments ?? [],
      threadContexts: [],
      environmentContexts: [],
      quoteContexts: [],
      selectedPromptEffort: null,
      selectedModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      multipleModelSelections: null,
      providerAvailable: true,
      selectedProvider: "codex",
      selectedModel: "gpt-5.4",
      selectedProviderModels: [],
      dispatchMode: scenario.dispatchMode ?? "auto",
    }),
    validateProviderInput: () => true,
    resetCursorState: vi.fn(),
    hasPendingAttachments: () => false,
  };
  const currentRouteThreadKeyRef = { current: ROUTE_KEY };
  const input = {
    environmentId: ENV,
    routeThreadKey: ROUTE_KEY,
    currentRouteThreadKeyRef,
    draftId: null,
    draftThread: null,
    activeThread: {
      id: THREAD.threadId,
      environmentId: ENV,
      worktreePath: null,
      createdAt: "2026-11-11T00:00:00.000Z",
      activeProviderThreadId: null,
    },
    activeThreadKey: ROUTE_KEY,
    activeThreadBranch: null,
    activeProject: { id: ProjectId.make("project-1"), environmentId: ENV, workspaceRoot: "/repo" },
    activeProjectDefaultModelSelection: null,
    activeMessageCount: 2,
    isServerThread: true,
    isLocalDraftThread: false,
    isGitRepo: true,
    phase: scenario.phase ?? "ready",
    runtimeMode: "full-access",
    sendEnvMode: "local",
    startFromOrigin: false,
    localCheckoutBranchMismatch: null,
    logicalProjectEnvironments: [],
    providerInstanceEntries: [],
    composerRef: { current: composer },
    composerDraftTarget: scenario.editingQueuedMessage ? QUEUED_EDIT : THREAD,
    threadDraftTarget: THREAD,
    promptRef: { current: TYPED },
    composerImagesRef: { current: [IMAGE] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    feedbackUploadsInFlightRef: { current: new Set<string>() },
    queuedRunEdit: { isEditing: scenario.editingQueuedMessage === true, saveEdit: saveQueuedEdit },
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    isSendBusy: false,
    sendQueuesBehindSetup: false,
    isDraftHeroState: false,
    panelAnimationsActive: false,
    panelAnimationDurationMs: 0,
    keepFullHistory: false,
    freshSessionAvailable: false,
    resumeCompactionTokens: null,
    usageLimitsKey: null,
    usageLimitsOffered: false,
    openUsageLimits: () => false,
    clearUsageLimitsFor: () => {},
    needsLoadBalancing: false,
    loadBalancing: { pending: false },
    readPendingEnvironmentChange: () => null,
    pendingApprovals: approvals,
    respondingRequestIds: [],
    activePendingUserInput: scenario.questionOpen ? { questionIndex: 0 } : null,
    onAdvanceActivePendingUserInput: advanceQuestion,
    onRespondToApproval: respondToApproval,
    beginLocalDispatch: () => {},
    resetLocalDispatch: () => {},
    beginWorktreeSetup: () => {},
    captureDraftHeroComposerRect: () => {},
    setDockedDraftHeroThreadKey: () => {},
    setSetupQueueSendThreadKey: () => {},
    setOptimisticUserMessages: (
      action: ChatMessage[] | ((current: ChatMessage[]) => ChatMessage[]),
    ) => {
      optimistic.messages = typeof action === "function" ? action(optimistic.messages) : action;
    },
    optimisticBlobPreviews: { track: () => {}, release: () => {} },
    setFeedbackSubmissionsByThreadKey: () => {},
    setThreadError: () => {},
    setKeepFullHistory: () => {},
    anchorNewTurn: () => {},
    acknowledgeActiveThreadWoke: () => {},
    sideChatDisabledReason: null,
    handleNewThreadInActiveProject: () => {},
    refreshBeforeSend: () => null,
    persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
  } as unknown as SendInput;
  return {
    input,
    currentRouteThreadKeyRef,
    hook: { current: null as HookResult | null },
    optimistic,
    saveQueuedEdit,
    advanceQuestion,
    respondToApproval,
  };
}

function Harness(props: { input: SendInput; hookRef: RefObject<HookResult | null> }) {
  const result = useComposerSend(props.input);
  useImperativeHandle(props.hookRef, () => result);
  return null;
}

function ImageCommentHarness({ input }: { input: SendInput }) {
  const { sendReviewComments, captureImageCommentSend } = useComposerSend(input);
  const send = useStableCallback(sendReviewComments);
  return (
    <ImageCommentsProvider
      binding={{
        threadRef: { environmentId: input.environmentId, threadId: input.activeThread!.id },
        workspaceRoot: undefined,
        send,
        captureSend: captureImageCommentSend,
      }}
    >
      {null}
    </ImageCommentsProvider>
  );
}

function send(hook: { current: HookResult | null }, ids: ReadonlyArray<string>) {
  if (!hook.current) throw new Error("hook did not render");
  return hook.current.sendReviewComments(ids.map(comment));
}

const sentMessage = () => mocks.startTurn.mock.calls[0]?.[0].input.message;
const sentRecordIds = () => sentMessage()?.context?.records.map((record) => record.contextId);
const recordIdOf = (id: string) => reviewCommentContextReference(comment(id)).contextId;

describe("review sends", () => {
  it("delivers a restored image pin through its original composer after switching threads", async () => {
    const { input, currentRouteThreadKeyRef } = setup({ phase: "running", dispatchMode: "queue" });
    const before = draft();
    const key = `t3code.pendingImagePins:${ROUTE_KEY}`;
    localStorage.setItem(
      key,
      JSON.stringify([
        {
          id: "restored",
          name: "mock.png",
          x: 0.2,
          y: 0.5,
          text: "Enlarge it",
          image: { source: "tool-output", itemId: "output", index: 0 },
        },
      ]),
    );
    using _storage = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    using _timers = fakeTimers();
    const anchorNewTurn = vi.fn();
    await using screen = await render(
      <ImageCommentHarness input={{ ...input, isSendBusy: true, anchorNewTurn }} />,
    );
    await act(() => vi.advanceTimersByTimeAsync(IMAGE_COMMENTS_DEBOUNCE_MS - 1));
    expect(mocks.startTurn).not.toHaveBeenCalled();

    const next = { environmentId: ENV, threadId: ThreadId.make("thread-2") };
    const nextKey = `${ENV}:${next.threadId}`;
    // A render with the composer already gone must not replace the last usable sender.
    input.composerRef.current = null;
    await screen.rerender(
      <ImageCommentHarness input={{ ...input, isSendBusy: true, anchorNewTurn }} />,
    );
    currentRouteThreadKeyRef.current = nextKey;
    await screen.rerender(
      <ImageCommentHarness
        input={{
          ...input,
          routeThreadKey: nextKey,
          activeThread: { ...input.activeThread!, id: next.threadId },
          activeThreadKey: nextKey,
          composerDraftTarget: next,
          threadDraftTarget: next,
        }}
      />,
    );
    // The previous turn is still sending when we leave. A retry must see its live lock clear,
    // even though the last render for the original thread still said it was busy.
    const { sendInFlight } = draftSendState(ROUTE_KEY);
    const advance = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await navigator.locks.request(key, () => {});
      });
    };
    sendInFlight.current = true;
    try {
      await advance(1);
      expect(mocks.startTurn).not.toHaveBeenCalled();
      expect(localStorage.getItem(key)).toContain("restored");
    } finally {
      sendInFlight.current = false;
    }
    await advance(IMAGE_COMMENTS_DEBOUNCE_MS);
    expect(mocks.startTurn).toHaveBeenCalledOnce();
    expect(anchorNewTurn).not.toHaveBeenCalled();
    expect(mocks.startTurn.mock.calls[0]![0]).toMatchObject({
      environmentId: ENV,
      input: {
        threadId: THREAD.threadId,
        dispatchMode: "queue",
        message: {
          context: { records: [{ kind: "review-comment", text: "Enlarge it", image: { pin: 1 } }] },
        },
      },
    });
    expect(localStorage.getItem(key)).toBe("[]");
    expect(draft()).toEqual(before);
    expect(useComposerDraftStore.getState().getComposerDraft(next)).toBeNull();
  });

  it("sends one comment alone and leaves the rest of the draft where it is", async () => {
    const { input, hook, optimistic } = setup();
    const store = useComposerDraftStore.getState();
    store.addReviewComment(THREAD, comment("waiting-1"));
    store.addReviewComment(THREAD, comment("waiting-2"));
    const before = draft();
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await expect(send(hook, ["now"])).resolves.toEqual({ status: "dispatched" });

    expect(mocks.startTurn).toHaveBeenCalledTimes(1);
    expect(sentRecordIds()).toEqual([recordIdOf("now")]);
    expect(sentMessage()?.text).toBe(referenceOf("now"));
    expect(sentMessage()?.attachments).toEqual([]);
    expect(mocks.startTurn.mock.calls[0]?.[0].input.dispatchMode).toBe("auto");
    expect(optimistic.messages).toHaveLength(1);
    // Typed text, the pasted image and the two comments that were only added to the message.
    expect(draft()).toEqual(before);
  });

  it("Send all sends the waiting comments and keeps the typed text", async () => {
    const { input, hook } = setup();
    const store = useComposerDraftStore.getState();
    store.addReviewComment(THREAD, comment("waiting-1"));
    store.addReviewComment(THREAD, comment("waiting-2"));
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await expect(send(hook, ["waiting-1", "waiting-2"])).resolves.toEqual({ status: "dispatched" });

    expect(sentRecordIds()).toEqual([recordIdOf("waiting-1"), recordIdOf("waiting-2")]);
    expect(sentMessage()?.text).not.toContain(TYPED);
    expect(draft()?.reviewComments).toEqual([]);
    expect(draft()?.prompt).toBe(TYPED);
    expect(draft()?.images).toHaveLength(1);
  });

  it("sends an image batch, not the command, while /fork is typed", async () => {
    const { input, hook } = setup();
    const onForkLatest = vi.fn(async () => {});
    // The command runs only from a draft that holds nothing else.
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    useComposerDraftStore.getState().setPrompt(THREAD, "/fork");
    await using _screen = await render(
      <Harness
        input={{ ...input, promptRef: { current: "/fork" }, onForkLatest }}
        hookRef={hook}
      />,
    );

    await expect(
      hook.current!.sendReviewComments([comment("one"), comment("two")], {
        threadRef: THREAD,
        keepOutOfDraft: true,
      }),
    ).resolves.toMatchObject({ status: "dispatched" });

    expect(sentRecordIds()).toEqual([recordIdOf("one"), recordIdOf("two")]);
    expect(onForkLatest).not.toHaveBeenCalled();
    expect(draft()?.prompt).toBe("/fork");
  });

  it.each(["retry", "unsigned", "signed_only"])(
    "keeps one draft comment through %s recovery",
    async (mode) => {
      const { input, hook } = setup();
      const failure =
        mode === "signed_only"
          ? Object.assign(new Error("Signed only"), { signedOnly: { reason: "unknown_key" } })
          : new MessageSigningFailedError({ message: "Key locked" });
      mocks.startTurn.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(failure)));
      await using _screen = await render(<Harness input={input} hookRef={hook} />);
      await expect(send(hook, ["retry-me"])).resolves.toMatchObject({
        status: "failed",
        signingBlocked: true,
      });
      expect(draft()?.reviewComments).toEqual([comment("retry-me")]);
      const notice = appAtomRegistry.get(composerSigningNoticeAtom).get(ROUTE_KEY);
      expect(notice?.kind).toBe(mode === "signed_only" ? "signed_only" : "signing_failed");
      if (mode === "unsigned" && notice?.kind === "signing_failed") notice.onSendUnsigned!();
      else notice!.onRetry!();
      await vi.waitFor(() => expect(draft()?.reviewComments).toHaveLength(0));
      expect(mocks.startTurn).toHaveBeenCalledTimes(2);
      const latest = mocks.startTurn.mock.calls[1]![0].input;
      expect(latest.message.context?.records.map((record) => record.contextId)).toEqual([
        recordIdOf("retry-me"),
      ]);
      expect("sendUnsigned" in latest).toBe(mode === "unsigned");
      expect(draft()?.prompt).toBe(TYPED);
    },
  );

  it("does not re-send a review comment deleted after a signing failure", async () => {
    const { input, hook } = setup();
    mocks.startTurn.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new MessageSigningFailedError({ message: "Key locked" }))),
    );
    await using _screen = await render(<Harness input={input} hookRef={hook} />);
    await send(hook, ["remove"]);
    useComposerDraftStore.getState().removeReviewComment(THREAD, "remove");
    const notice = appAtomRegistry.get(composerSigningNoticeAtom).get(ROUTE_KEY);
    notice!.onRetry!();
    expect(mocks.startTurn).toHaveBeenCalledOnce();
    expect(draft()?.reviewComments).toEqual([]);
  });

  it("keeps the comments and says why when the dispatch fails", async () => {
    const { input, hook, optimistic } = setup();
    useComposerDraftStore.getState().addReviewComment(THREAD, comment("waiting-1"));
    const before = draft();
    mocks.startTurn.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Server said no"))));
    using toast = vi.spyOn(toastManager, "add");
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await expect(send(hook, ["waiting-1"])).resolves.toEqual({
      status: "failed",
      reason: "Server said no",
    });

    expect(draft()).toEqual(before);
    expect(optimistic.messages).toEqual([]);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description: expect.stringContaining("Server said no"),
      }),
    );
  });

  it.each([
    {
      name: "a queued message is being edited",
      scenario: { editingQueuedMessage: true },
      reason: "Finish editing the queued message first.",
    },
    {
      name: "a question from the agent is open",
      scenario: { questionOpen: true },
      reason: "Answer the agent's question first.",
    },
    {
      name: "an approval is waiting",
      scenario: { approvalWaiting: true },
      reason: "Answer the pending approval first.",
    },
  ])("refuses while $name", async ({ scenario, reason }) => {
    const { input, hook, saveQueuedEdit, advanceQuestion, respondToApproval } = setup(scenario);
    using toast = vi.spyOn(toastManager, "add");
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await expect(send(hook, ["now"])).resolves.toEqual({ status: "refused", reason });

    expect(mocks.startTurn).not.toHaveBeenCalled();
    // The comment must not land in the queued message, answer the question or decline the approval.
    expect(saveQueuedEdit).not.toHaveBeenCalled();
    expect(advanceQuestion).not.toHaveBeenCalled();
    expect(respondToApproval).not.toHaveBeenCalled();
    // It waits in the thread's own message, beside what was typed there, where no edit discards it.
    expect(draft()?.reviewComments.map((kept) => kept.id)).toEqual(["now"]);
    expect(draft()?.prompt).toBe(`${TYPED} ${referenceOf("now")} `);
    expect(draft()?.images).toHaveLength(1);
    expect(useComposerDraftStore.getState().getComposerDraft(QUEUED_EDIT)).toBeNull();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining(reason) }),
    );
  });

  it("refuses a send meant for another thread, and keeps a pin's words out of the draft", async () => {
    const { input, hook } = setup();
    const before = draft();
    using toast = vi.spyOn(toastManager, "add");
    await using _screen = await render(<Harness input={input} hookRef={hook} />);
    const reason = "You moved to another thread before they went.";

    await expect(
      hook.current!.sendReviewComments([comment("pin")], {
        threadRef: { environmentId: ENV, threadId: ThreadId.make("thread-2") },
        keepOutOfDraft: true,
      }),
    ).resolves.toEqual({ status: "refused", reason });

    expect(mocks.startTurn).not.toHaveBeenCalled();
    expect(draft()).toEqual(before);
    expect(draft()?.reviewComments).toEqual([]);
    expect(toast).toHaveBeenCalledTimes(1);
    const description = toast.mock.calls[0]![0].description;
    expect(description).toBe(reason);
    expect(String(description)).not.toContain("message draft");
  });

  it("does not freeze transient route guards or save an unrelated queued edit after leaving", async () => {
    const { input, hook, currentRouteThreadKeyRef, saveQueuedEdit } = setup({
      editingQueuedMessage: true,
    });
    await using screen = await render(
      <Harness
        input={{
          ...input,
          threadDetailLoading: true,
          isRevertingCheckpoint: true,
          activeEnvironmentUnavailable: true,
        }}
        hookRef={hook}
      />,
    );
    const send = hook.current!.captureImageCommentSend()!;
    currentRouteThreadKeyRef.current = "another-thread";
    input.composerRef.current = null;
    await screen.unmount();
    await expect(
      send([comment("pin")], { threadRef: THREAD, keepOutOfDraft: true }),
    ).resolves.toMatchObject({ status: "dispatched" });
    expect(saveQueuedEdit).not.toHaveBeenCalled();
    expect(mocks.startTurn).toHaveBeenCalledOnce();
  });

  it("sends image feedback while an unrelated composer attachment is being pasted", async () => {
    const { input, hook } = setup();
    using _paste = vi
      .spyOn(input.composerRef.current!, "hasPendingAttachments")
      .mockReturnValue(true);
    const before = draft();
    await using _screen = await render(<Harness input={input} hookRef={hook} />);
    await expect(
      hook.current!.sendReviewComments([comment("pin")], {
        threadRef: THREAD,
        keepOutOfDraft: true,
      }),
    ).resolves.toMatchObject({ status: "dispatched" });
    expect(draft()).toEqual(before);
    expect(mocks.startTurn).toHaveBeenCalledOnce();
  });

  it("leaves a fresh session armed for the next composer message", async () => {
    const { input, hook } = setup();
    await using _screen = await render(
      <Harness input={{ ...input, freshSessionAvailable: true }} hookRef={hook} />,
    );
    armFreshSession(ROUTE_KEY);
    using _arm = { [Symbol.dispose]: () => disarmFreshSession(ROUTE_KEY) };
    await expect(
      hook.current!.sendReviewComments([comment("pin")], {
        threadRef: THREAD,
        keepOutOfDraft: true,
      }),
    ).resolves.toMatchObject({ status: "dispatched" });
    expect(mocks.startTurn.mock.calls[0]![0].input).not.toHaveProperty("freshContext");
    expect(readFreshSessionArm(ROUTE_KEY)).toBeDefined();
  });

  it("checks the original thread for approvals arriving and clearing after navigation", async () => {
    const { input, hook, currentRouteThreadKeyRef, respondToApproval } = setup();
    await using screen = await render(<Harness input={input} hookRef={hook} />);
    const send = hook.current!.captureImageCommentSend()!;
    currentRouteThreadKeyRef.current = "another-thread";
    input.composerRef.current = null;
    await screen.unmount();
    const requests = Atom.make<PendingThreadRequests | null>({
      approvals: [
        {
          requestId: RuntimeRequestId.make("new-approval"),
          requestKind: "command",
          createdAt: "2026-11-11T01:00:00.000Z",
          responseCapability: "live",
        },
      ],
      userInputs: [],
    });
    using _requests = vi
      .spyOn(environmentThreadDetails, "pendingRequestsAtom")
      .mockImplementation((ref) => {
        expect(ref).toEqual(THREAD);
        return requests;
      });
    const attempt = () => send([comment("pin")], { threadRef: THREAD, keepOutOfDraft: true });
    await expect(attempt()).resolves.toMatchObject({ status: "refused" });
    expect(respondToApproval).not.toHaveBeenCalled();
    expect(mocks.startTurn).not.toHaveBeenCalled();
    appAtomRegistry.set(requests, { approvals: [], userInputs: [] });
    await expect(attempt()).resolves.toMatchObject({ status: "dispatched" });
    expect(mocks.startTurn).toHaveBeenCalledOnce();
  });

  it("uses the thread list for new requests when the previous detail stream has closed", async () => {
    const { input, hook, currentRouteThreadKeyRef, advanceQuestion } = setup();
    await using screen = await render(<Harness input={input} hookRef={hook} />);
    const send = hook.current!.captureImageCommentSend()!;
    currentRouteThreadKeyRef.current = "another-thread";
    input.composerRef.current = null;
    await screen.unmount();
    const shell = {
      ...input.activeThread!,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      latestRun: null,
      runtime: null,
    };
    const row = Atom.make({ ...shell, hasPendingUserInput: true });
    using _shell = vi
      .spyOn(environmentThreadShells, "threadShellAtom")
      .mockImplementation((ref) => {
        expect(ref).toEqual(THREAD);
        return row;
      });
    const attempt = () => send([comment("pin")], { threadRef: THREAD, keepOutOfDraft: true });
    await expect(attempt()).resolves.toMatchObject({ status: "refused" });
    expect(advanceQuestion).not.toHaveBeenCalled();
    appAtomRegistry.set(row, { ...shell, hasPendingApprovals: true });
    await expect(attempt()).resolves.toMatchObject({ status: "refused" });
    expect(mocks.startTurn).not.toHaveBeenCalled();
    appAtomRegistry.set(row, shell);
    await expect(attempt()).resolves.toMatchObject({ status: "dispatched" });
    expect(mocks.startTurn).toHaveBeenCalledOnce();
  });

  it("shows the reason for a blocked image batch once across idle retries", async () => {
    const { input, hook, respondToApproval } = setup({ approvalWaiting: true });
    using toast = vi.spyOn(toastManager, "add");
    await using _screen = await render(<Harness input={input} hookRef={hook} />);
    const attempt = (id: string) =>
      hook.current!.sendReviewComments([comment(id)], { threadRef: THREAD, keepOutOfDraft: true });
    await attempt("first");
    await attempt("first");
    expect(toast).toHaveBeenCalledOnce();
    await attempt("second");
    expect(toast).toHaveBeenCalledTimes(2);
    expect(respondToApproval).not.toHaveBeenCalled();
    expect(mocks.startTurn).not.toHaveBeenCalled();
    expect(draft()?.reviewComments).toEqual([]);
  });

  it("tells a refused line comment it waits in the message draft", async () => {
    const { input, hook } = setup({ approvalWaiting: true });
    using toast = vi.spyOn(toastManager, "add");
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await expect(send(hook, ["now"])).resolves.toMatchObject({ status: "refused" });

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Answer the pending approval first. It is in your message draft.",
      }),
    );
  });

  it("refuses a second send while the first is still going out", async () => {
    const { input, hook } = setup();
    let finishFirst!: (result: TurnResult) => void;
    mocks.startTurn.mockReturnValueOnce(
      new Promise<TurnResult>((resolve) => {
        finishFirst = resolve;
      }),
    );
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    const firstSend = send(hook, ["first"]);
    await expect(send(hook, ["second"])).resolves.toEqual({
      status: "refused",
      reason: "Another message is still being sent.",
    });
    finishFirst(AsyncResult.success(undefined));

    await expect(firstSend).resolves.toEqual({ status: "dispatched" });
    expect(mocks.startTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { preference: "queue", outcome: { status: "queued" } },
    { preference: "steer", outcome: { status: "dispatched" } },
  ] as const)("goes into a running turn by the $preference preference", async (row) => {
    const { input, hook } = setup({ phase: "running", dispatchMode: row.preference });
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await expect(send(hook, ["now"])).resolves.toEqual(row.outcome);

    expect(mocks.startTurn.mock.calls[0]?.[0].input.dispatchMode).toBe(row.preference);
  });
});

describe("annotation sends", () => {
  it("still send the whole draft and clear it", async () => {
    const { input, hook } = setup();
    await using _screen = await render(<Harness input={input} hookRef={hook} />);
    const annotation = {
      id: "picked",
      pageUrl: "http://localhost:5173/",
      pageTitle: null,
      comment: "tighten this",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-11-11T00:00:00.000Z",
    };
    useComposerDraftStore.getState().addPreviewAnnotation(THREAD, annotation);

    await hook.current?.onSend(undefined, "auto", "foreground", {
      kind: "preview-annotation",
      annotation,
      image: null,
    });

    expect(sentMessage()?.text).toContain(TYPED);
    expect(sentMessage()?.attachments).toHaveLength(1);
    expect(draft()?.prompt ?? "").toBe("");
    expect(draft()?.images ?? []).toEqual([]);
  });
});

describe("Item 6: Replacing a message requires signing and waits for recorded override", () => {
  const TARGET = {
    environmentId: ENV,
    threadId: THREAD.threadId,
    messageId: "msg-to-replace" as never,
  };

  it("refuses sendUnsigned while replacing without attaching overrides or opening Notify", async () => {
    const { input, hook } = setup();
    openOverrideNotifyModal(null);
    setComposerSigningNotice(ROUTE_KEY, null);
    setComposerReplacingMessage(THREAD, { target: TARGET, preview: "Old words" });
    await using _screen = await render(<Harness input={input} hookRef={hook} />);

    await hook.current?.onSend(undefined, "auto", "foreground", undefined, undefined, undefined, {
      sendUnsigned: true,
    });

    expect(mocks.startTurn).not.toHaveBeenCalled();
    expect(appAtomRegistry.get(pendingOverrideNotifyAtom)).toBeNull();
    const notice = appAtomRegistry.get(composerSigningNoticeAtom).get(ROUTE_KEY);
    expect(notice?.kind).toBe("signing_failed");
    if (notice?.kind === "signing_failed") {
      expect(notice.canSendUnsigned).toBe(false);
    }
    setComposerReplacingMessage(THREAD, null);
  });

  it("does not open Notify when the override has not been recorded on the server", async () => {
    const { input, hook } = setup();
    const prevBridge = window.desktopBridge;
    try {
      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map([[ENV, true]]));
      appAtomRegistry.set(seededIdentityOverridesAtom, new Map([[ENV, { overrides: [] }]]));
      appAtomRegistry.set(seededDesktopKeysStateAtom, {
        supported: true,
        keys: [
          {
            fingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
            keyId: "66778899AABBCCDD",
            person: "Mara Vance",
            github: "maravance",
            createdAt: "2026-12-20T00:00:00.000Z",
            isDefault: true,
            projectIds: [],
            publicKey: "fake",
          },
        ],
        defaultFingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
        projectKeyOverrides: {},
      });
      window.desktopBridge = {
        ...(prevBridge ?? ({} as NonNullable<typeof window.desktopBridge>)),
        getLocalEnvironmentEnabled: () => false,
        getLocalEnvironmentBootstraps: () => [],
        identity: {} as never,
      };
      openOverrideNotifyModal(null);
      setComposerReplacingMessage(THREAD, { target: TARGET, preview: "Old words" });
      await using _screen = await render(<Harness input={input} hookRef={hook} />);

      await hook.current?.onSend(undefined, "auto", "foreground");

      expect(mocks.startTurn).toHaveBeenCalledOnce();
      expect(appAtomRegistry.get(pendingOverrideNotifyAtom)).toBeNull();
    } finally {
      setComposerReplacingMessage(THREAD, null);
      openOverrideNotifyModal(null);
      appAtomRegistry.set(seededDesktopKeysStateAtom, null);
      appAtomRegistry.set(seededIdentityOverridesAtom, new Map());
      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map());
      if (prevBridge === undefined) delete window.desktopBridge;
      else window.desktopBridge = prevBridge;
    }
  });

  it("opens Notify once the server records the replacement override", async () => {
    const { input, hook } = setup();
    const prevBridge = window.desktopBridge;
    try {
      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map([[ENV, true]]));
      appAtomRegistry.set(seededIdentityOverridesAtom, new Map([[ENV, { overrides: [] }]]));
      appAtomRegistry.set(seededDesktopKeysStateAtom, {
        supported: true,
        keys: [
          {
            fingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
            keyId: "66778899AABBCCDD",
            person: "Mara Vance",
            github: "maravance",
            createdAt: "2026-12-20T00:00:00.000Z",
            isDefault: true,
            projectIds: [],
            publicKey: "fake",
          },
        ],
        defaultFingerprint: "AABBCCDDEEFF00112233445566778899AABBCCDD",
        projectKeyOverrides: {},
      });
      window.desktopBridge = {
        ...(prevBridge ?? ({} as NonNullable<typeof window.desktopBridge>)),
        getLocalEnvironmentEnabled: () => false,
        getLocalEnvironmentBootstraps: () => [],
        identity: {} as never,
      };
      mocks.startTurn.mockImplementationOnce(async (call) => {
        const replacementMessageId = (call.input.message as { messageId?: string }).messageId;
        appAtomRegistry.set(
          seededIdentityOverridesAtom,
          new Map([
            [
              ENV,
              {
                overrides: [
                  {
                    target: TARGET,
                    how: "replaced",
                    by: {
                      environmentId: ENV,
                      threadId: THREAD.threadId,
                      messageId: replacementMessageId as never,
                    },
                    at: "2026-12-26T00:00:00.000Z",
                    text: TYPED,
                    statement: {
                      version: 1,
                      signers: ["github:maravance" as never],
                      to: { environmentId: ENV, threadId: THREAD.threadId },
                      id: replacementMessageId as never,
                      date: "2026-12-26T00:00:00.000Z",
                      kind: "message",
                      files: [],
                      overrides: TARGET,
                    },
                    armored: "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----",
                  },
                ],
              },
            ],
          ]),
        );
        return AsyncResult.success(undefined);
      });
      openOverrideNotifyModal(null);
      setComposerReplacingMessage(THREAD, { target: TARGET, preview: "Old words" });
      await using _screen = await render(<Harness input={input} hookRef={hook} />);

      await hook.current?.onSend(undefined, "auto", "foreground");

      expect(mocks.startTurn).toHaveBeenCalledOnce();
      expect(appAtomRegistry.get(pendingOverrideNotifyAtom)).toEqual({
        environmentId: ENV,
        target: TARGET,
        kind: "replace",
      });
    } finally {
      setComposerReplacingMessage(THREAD, null);
      openOverrideNotifyModal(null);
      appAtomRegistry.set(seededDesktopKeysStateAtom, null);
      appAtomRegistry.set(seededIdentityOverridesAtom, new Map());
      appAtomRegistry.set(seededOffersSignedMessagesAtom, new Map());
      if (prevBridge === undefined) delete window.desktopBridge;
      else window.desktopBridge = prevBridge;
    }
  });
});
