import {
  EnvironmentId,
  NodeId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { MessageSigningFailedError } from "@t3tools/client-runtime/operations";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const orchestrationCommandMock = vi.hoisted(() => ({
  handler: null as ((command: unknown, value: unknown) => Promise<unknown>) | null,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useOrchestrationCommand: (command, options, permitted) => {
      const real = actual.useOrchestrationCommand(command, options, permitted);
      return async (value) => {
        if (orchestrationCommandMock.handler !== null) {
          return (await orchestrationCommandMock.handler(command, value)) as never;
        }
        return real(value as never);
      };
    },
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readEnvironmentScope: (environmentId, scope) =>
      orchestrationCommandMock.handler !== null
        ? true
        : actual.readEnvironmentScope(environmentId, scope),
  };
});

vi.mock(import("../ChatMarkdown"), async (importOriginal) => ({
  ...(await importOriginal()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

import { act, fakeTimers, render } from "../../../test/render";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { threadContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { questionAttachmentDraftId } from "../../questionAttachments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { composerSigningNoticeAtom, setComposerSigningNotice } from "../../state/signedMessages";
import { threadEnvironment } from "../../state/threads";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { pendingDraftWork } from "./pendingDraftWork";
import { usePendingThreadRequests, usePendingUserInputDraft } from "./usePendingThreadRequests";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt = {
  requestId: RuntimeRequestId.make("question-navigation"),
  createdAt: "2026-10-09T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live" as const,
  questions: [0, 1, 2].map((index) => ({
    id: `question-${index}`,
    header: `Question ${index + 1}`,
    question: `Choose for question ${index + 1}`,
    options: [{ label: "Incremental", description: "One module at a time" }],
    multiSelect: false,
  })),
};

function questionProjection(threadId: ThreadId, requestIds = ["first", "second"]) {
  const projection = makeThreadProjectionFixture();
  return {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runtimeRequests: requestIds.map((id) => ({
      id: RuntimeRequestId.make(id),
      nodeId: NodeId.make(id),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: projection.updatedAt,
      resolvedAt: null,
    })),
    turnItems: requestIds.map((id, ordinal) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: NodeId.make(id),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: projection.updatedAt,
      completedAt: projection.updatedAt,
      updatedAt: projection.updatedAt,
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make(id),
      questions: prompt.questions,
    })),
  } satisfies OrchestrationV2ThreadProjection;
}

interface ProbeProps {
  environmentId: EnvironmentId;
  projection: OrchestrationV2ThreadProjection;
  loading?: boolean;
  draftTarget?: DraftId;
  promptRef?: { current: string };
  composerRef?: { current: ChatComposerHandle | null };
}

function useProbeRequests({
  environmentId,
  projection,
  loading = false,
  draftTarget,
  promptRef: externalPromptRef,
  composerRef: externalComposerRef,
}: ProbeProps) {
  const internalPromptRef = useRef("");
  const promptRef = externalPromptRef ?? internalPromptRef;
  const internalComposerRef = useRef<ChatComposerHandle | null>(null);
  const composerRef = externalComposerRef ?? internalComposerRef;
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: projection.thread.id,
    serverProjection: loading ? null : projection,
    supportsQuestionAttachments: false,
    composerDraftTarget: draftTarget ?? { environmentId, threadId: projection.thread.id },
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    promptRef,
    composerRef,
    setThreadError: () => {},
  });
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: projection.thread.id,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: false,
  });
  return { ...requests, ...draft };
}

let requests: ReturnType<typeof useProbeRequests>;

function PendingRequestsProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  useLayoutEffect(() => {
    requests = state;
  });
  return null;
}

it("retains answers, selections and question position after leaving chat, including while the projection reloads", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("remount-environment");
  const projection = questionProjection(threadRef.threadId);
  const probe = (loading = false) => (
    <PendingRequestsProbe environmentId={environmentId} projection={projection} loading={loading} />
  );
  await using screen = await render(probe());
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("question-0", "Keep my text"),
  );
  await act(() => requests.onAdvanceActivePendingUserInput());
  await act(() => requests.onSelectActivePendingUserInputOption("question-1", "Incremental"));
  await act(() => requests.onAdvanceActivePendingUserInput());
  const expected = {
    activePendingQuestionIndex: 2,
    activePendingDraftAnswers: {
      "question-0": { customAnswer: "Keep my text" },
      "question-1": { selectedOptionValues: ["Incremental"] },
    },
  };
  expect(requests).toMatchObject(expected);

  // New thread and Settings both unmount the chat that owns this hook.
  await screen.rerender(null);
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);

  await screen.rerender(null);
  await screen.rerender(probe(true));
  expect(requests.activePendingUserInput).toBeNull();
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);
});

function QuestionPositionProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <output>Question {state.activePendingQuestionIndex + 1}</output>
      <button
        type="button"
        onClick={() => state.onSelectActivePendingUserInputOption("question-0", "Incremental")}
      >
        Choose Incremental
      </button>
      <button type="button" onClick={() => state.onAdvanceActivePendingUserInput()}>
        Submit
      </button>
    </>
  );
}

it("stays on an unanswered question or one with pending draft work when the composer submits", async () => {
  const environmentId = EnvironmentId.make("unanswered-environment");
  await using screen = await render(
    <QuestionPositionProbe
      environmentId={environmentId}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  const submit = screen.getByRole("button", { name: "Submit" });
  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 1");

  await userEvent.click(screen.getByRole("button", { name: "Choose Incremental" }));
  const questionKey = questionAttachmentDraftId(
    environmentId,
    threadRef.threadId,
    "first",
    "question-0",
  );
  pendingDraftWork.begin(questionKey);
  try {
    await userEvent.click(submit);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Question 1");
  } finally {
    pendingDraftWork.end(questionKey);
  }

  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 2");
});

function PanelProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <button type="button">Elsewhere</button>
      <ComposerPendingUserInputPanel
        pendingUserInputs={state.pendingUserInputs}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={state.activePendingDraftAnswers}
        questionIndex={state.activePendingQuestionIndex}
        onToggleOption={state.onSelectActivePendingUserInputOption}
        onAdvance={state.onAdvanceActivePendingUserInput}
        onDismiss={() => {}}
      />
    </>
  );
}

it("keeps keyboard focus on the options when an answer moves to the next question", async () => {
  await using screen = await render(
    <PanelProbe
      environmentId={EnvironmentId.make("focus-environment")}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  using _timers = fakeTimers();
  const option = screen.getByRole("button", { name: /Incremental/ });
  option.element().focus();
  await userEvent.keyboard("{Enter}");
  await act(() => vi.advanceTimersByTime(200));
  await expect.element(screen.getByText("Choose for question 2")).toBeVisible();
  await expect.element(option).toHaveFocus();
  await expect
    .element(screen.getByRole("group", { name: "Choose for question 2" }))
    .toContainElement(option.element() as HTMLElement);

  const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
  elsewhere.element().focus();
  await userEvent.keyboard("1");
  await act(() => vi.advanceTimersByTime(200));
  await expect.element(screen.getByText("Choose for question 3")).toBeVisible();
  await expect.element(elsewhere).toHaveFocus();
});

it("isolates drafts by environment, thread and request and discards only resolved requests", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("scope-environment");
  const projection = questionProjection(threadRef.threadId);
  const scopes = [
    { environmentId, projection },
    { environmentId: EnvironmentId.make("other-environment"), projection },
    { environmentId, projection: questionProjection(ThreadId.make("other-thread")) },
    { environmentId, projection: questionProjection(threadRef.threadId, ["second", "first"]) },
  ];
  await using screen = await render(null);
  const show = (scope: ComponentProps<typeof PendingRequestsProbe>) =>
    screen.rerender(<PendingRequestsProbe {...scope} />);
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(0);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBeUndefined();
    await act(() =>
      requests.onChangeActivePendingUserInputCustomAnswer("question-0", `Answer ${index}`),
    );
    await act(() => requests.onAdvanceActivePendingUserInput());
  }

  // "first" was answered on another device.
  await show({
    environmentId,
    projection: {
      ...projection,
      runtimeRequests: projection.runtimeRequests.map((request) =>
        request.id === "first"
          ? { ...request, status: "resolved", resolvedAt: projection.updatedAt }
          : request,
      ),
    },
  });
  expect(requests.activePendingUserInput?.requestId).toBe("second");
  await act(() =>
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadRef.threadId,
    )([
      { id: RuntimeRequestId.make("first"), status: "resolved" },
      { id: RuntimeRequestId.make("second"), status: "pending" },
    ]),
  );
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(index === 0 ? 0 : 1);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBe(
      index === 0 ? undefined : `Answer ${index}`,
    );
  }
});

it.each([
  { name: "sets the custom answer's image aside with its text", text: "Maybe this shade", held: 0 },
  { name: "sets an image-only custom answer aside", text: "", held: 0 },
  {
    name: "keeps the custom answer and its image when the composer has no room for it",
    text: "Maybe this shade",
    held: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  },
])("$name when an option replaces it", async ({ text, held }) => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make(
    `displaced-attachments-environment-${held}-${text.length}`,
  );
  const projection = questionProjection(threadRef.threadId, ["displaced"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "displaced",
    "question-0",
  );
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  if (text) {
    await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", text));
  }
  const image = (id: string) => ({
    type: "image" as const,
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: `blob:${id}`,
    file: new File([id], `${id}.png`, { type: "image/png" }),
  });
  useComposerDraftStore.getState().addImages(
    threadDraft,
    Array.from({ length: held }, (_, index) => image(`held-${index}`)),
  );
  useComposerDraftStore.getState().addImages(questionDraft, [image("shade")]);

  let taken = false;
  await act(() => {
    taken = requests.onSelectActivePendingUserInputOption("question-0", "Incremental");
  });

  const store = useComposerDraftStore.getState();
  const ids = (draft: typeof threadDraft | typeof questionDraft) =>
    (store.getComposerDraft(draft)?.images ?? []).map(({ id }) => id);
  const moved = held === 0;
  expect(taken).toBe(moved);
  expect(store.getComposerDraft(threadDraft)?.prompt ?? "").toBe(moved ? text : "");
  expect(ids(moved ? threadDraft : questionDraft)).toContain("shade");
  expect(ids(moved ? questionDraft : threadDraft)).not.toContain("shade");
  // What is submitted: the option alone, or still the custom answer with its image.
  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject(
    moved
      ? { customAnswer: "", selectedOptionValues: ["Incremental"], attachmentCount: 0 }
      : { customAnswer: text, attachmentCount: 1 },
  );
  if (!moved) {
    expect(requests.activePendingDraftAnswers["question-0"]?.selectedOptionValues).toBeUndefined();
  }
});

it("gives the image back to a custom answer restored with undo, which keeps its thread chip", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("restored-attachments-environment");
  const projection = questionProjection(threadRef.threadId, ["restored"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "restored",
    "question-0",
  );
  const reference = threadContextRecord(
    { environmentId, threadId: ThreadId.make("reference-thread") },
    "Reference work",
  );
  const answer = `Like ${formatInlineContextReference(threadContextReference(reference))}`;
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  const store = useComposerDraftStore.getState();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  store.setThreadContexts(questionDraft, [reference]);
  store.addImages(questionDraft, [
    {
      type: "image",
      id: "shade",
      name: "shade.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:shade",
      file: new File(["shade"], "shade.png", { type: "image/png" }),
    },
  ]);

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(store.getComposerDraft(threadDraft)?.images).toHaveLength(1);
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(store.getComposerDraft(threadDraft)?.images ?? []).toEqual([]);
  expect(store.getComposerDraft(questionDraft)).toMatchObject({
    images: [expect.objectContaining({ id: "shade", previewUrl: "blob:shade" })],
    threadContexts: [reference],
  });
});

it("retries and sends unsigned question answers and approval feedback from live draft and clears composer on success", async () => {
  const environmentId = EnvironmentId.make("retry-live-draft-environment");
  const baseProjection = makeThreadProjectionFixture();
  const threadId = ThreadId.make("retry-live-draft-thread");
  const questionReqId = RuntimeRequestId.make("retry-question-1");
  const approvalReqId = RuntimeRequestId.make("retry-approval-1");
  const singleQuestion = [
    {
      id: "q1",
      header: "Target",
      question: "Which target?",
      options: [
        { label: "Staging", description: "Safe" },
        { label: "Production", description: "Live" },
      ],
      multiSelect: false,
    },
  ];
  const projection: OrchestrationV2ThreadProjection = {
    ...baseProjection,
    thread: { ...baseProjection.thread, id: threadId },
    runtimeRequests: [
      {
        id: questionReqId,
        nodeId: NodeId.make("node-q"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: baseProjection.updatedAt,
        resolvedAt: null,
      },
      {
        id: approvalReqId,
        nodeId: NodeId.make("node-a"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("sess-retry"),
          supportsFeedback: true,
        },
        createdAt: baseProjection.updatedAt,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item-q"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-q"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: baseProjection.updatedAt,
        completedAt: baseProjection.updatedAt,
        updatedAt: baseProjection.updatedAt,
        type: "user_input_request",
        requestId: questionReqId,
        questions: singleQuestion,
      },
      {
        id: TurnItemId.make("item-a"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-a"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Run deploy",
        startedAt: baseProjection.updatedAt,
        completedAt: null,
        updatedAt: baseProjection.updatedAt,
        type: "approval_request",
        requestId: approvalReqId,
        requestKind: "command",
        prompt: "pnpm deploy",
        options: [
          { decision: "accept", label: "Allow" },
          { decision: "decline", label: "Deny" },
        ],
      },
    ],
  };

  const userInputCalls: Array<{
    readonly answers: Record<string, unknown>;
    readonly sendUnsigned?: boolean;
  }> = [];
  const approvalCalls: Array<{
    readonly decision: string;
    readonly feedback?: string;
    readonly sendUnsigned?: boolean;
  }> = [];
  let failUserInputCount = 2;
  let failApprovalCount = 1;
  orchestrationCommandMock.handler = async (command, value) => {
    if (command === threadEnvironment.respondToUserInput) {
      const payload = (
        value as { input: { answers: Record<string, unknown>; sendUnsigned?: boolean } }
      ).input;
      userInputCalls.push({
        answers: payload.answers,
        ...(payload.sendUnsigned === undefined ? {} : { sendUnsigned: payload.sendUnsigned }),
      });
      if (failUserInputCount > 0) {
        failUserInputCount -= 1;
        return AsyncResult.failure(
          Cause.fail(
            new MessageSigningFailedError({
              message: "English fallback",
              i18nMessage: ["Keychain locked"],
            }),
          ),
        );
      }
      return AsyncResult.success(undefined);
    }
    if (command === threadEnvironment.respondToApproval) {
      const payload = (
        value as { input: { decision: string; feedback?: string; sendUnsigned?: boolean } }
      ).input;
      approvalCalls.push({
        decision: payload.decision,
        ...(payload.feedback === undefined ? {} : { feedback: payload.feedback }),
        ...(payload.sendUnsigned === undefined ? {} : { sendUnsigned: payload.sendUnsigned }),
      });
      if (failApprovalCount > 0) {
        failApprovalCount -= 1;
        return AsyncResult.failure(
          Cause.fail(new MessageSigningFailedError({ message: "Keychain locked" })),
        );
      }
      return AsyncResult.success(undefined);
    }
    return AsyncResult.success(undefined);
  };

  const promptRef = { current: "Old feedback" };
  const resetCursorState = vi.fn();
  const composerRef = {
    current: { resetCursorState } as unknown as ChatComposerHandle,
  };
  const threadDraft = { environmentId, threadId };
  const routeKey = scopedThreadKey(threadDraft);
  try {
    setComposerSigningNotice(routeKey, {
      kind: "signing_failed",
      message: "Stale composer signing failure",
      canSendUnsigned: true,
    });
    await using _screen = await render(
      <PendingRequestsProbe
        environmentId={environmentId}
        projection={projection}
        promptRef={promptRef}
        composerRef={composerRef}
      />,
    );

    await act(() => requests.onChangeActivePendingUserInputCustomAnswer("q1", "First answer"));
    await act(async () => {
      requests.onAdvanceActivePendingUserInput();
      await Promise.resolve();
    });
    expect(requests.signingFailures[questionReqId]?.message).toBe("Keychain locked");
    expect(appAtomRegistry.get(composerSigningNoticeAtom).get(routeKey)).toBeUndefined();

    await act(() => requests.onChangeActivePendingUserInputCustomAnswer("q1", "Updated answer"));
    await act(async () => {
      requests.signingFailures[questionReqId]?.onRetry();
      await Promise.resolve();
    });
    await act(() => requests.onChangeActivePendingUserInputCustomAnswer("q1", "Final unsigned"));
    await act(async () => {
      requests.signingFailures[questionReqId]?.onSendUnsigned();
      await Promise.resolve();
    });

    expect(userInputCalls).toEqual([
      { answers: { q1: "First answer" } },
      { answers: { q1: "Updated answer" } },
      { answers: { q1: "Final unsigned" }, sendUnsigned: true },
    ]);

    setComposerSigningNotice(routeKey, {
      kind: "signing_failed",
      message: "Stale composer signing failure",
      canSendUnsigned: true,
    });
    useComposerDraftStore.getState().setPrompt(threadDraft, "Old feedback");
    await act(async () => {
      await requests.onRespondToApproval(approvalReqId, "decline", "Old feedback");
    });
    expect(requests.signingFailures[approvalReqId]?.message).toBe("Keychain locked");
    expect(appAtomRegistry.get(composerSigningNoticeAtom).get(routeKey)).toBeUndefined();

    useComposerDraftStore.getState().setPrompt(threadDraft, "Revised feedback");
    promptRef.current = "Revised feedback";
    await act(async () => {
      requests.signingFailures[approvalReqId]?.onRetry();
      await Promise.resolve();
    });

    expect(approvalCalls).toEqual([
      { decision: "decline", feedback: "Old feedback" },
      { decision: "decline", feedback: "Revised feedback" },
    ]);
    expect(promptRef.current).toBe("");
    expect(useComposerDraftStore.getState().getComposerDraft(threadDraft)?.prompt ?? "").toBe("");
    expect(resetCursorState).toHaveBeenCalledTimes(1);
  } finally {
    orchestrationCommandMock.handler = null;
    setComposerSigningNotice(routeKey, null);
    useComposerDraftStore.getState().clearComposerContent(threadDraft);
  }
});
