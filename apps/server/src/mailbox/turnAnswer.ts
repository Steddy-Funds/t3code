import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type Run = OrchestrationV2Run;
type Message = OrchestrationV2ConversationMessage;
type UserItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

const continues = (run: Run, earlier: RunId) =>
  run.restartContinuationOfRunId === earlier ||
  run.usageLimitContinuationOfRunId === earlier ||
  run.pauseContinuationOfRunId === earlier ||
  run.manualContinuationOfRunId === earlier;

const follow = (
  runs: ReadonlyArray<Run>,
  from: RunId,
  nextOf: (run: Run) => Run | undefined,
): Run | undefined => {
  const seen = new Set<RunId>();
  let run = runs.find(({ id }) => id === from);
  while (run !== undefined && !seen.has(run.id)) {
    seen.add(run.id);
    const next = nextOf(run);
    if (next === undefined) break;
    run = next;
  }
  return run;
};

export const turnOf = (runs: ReadonlyArray<Run>, runId: RunId) => {
  const first = follow(runs, runId, ({ mergedIntoRunId }) =>
    runs.find(({ id }) => id === mergedIntoRunId),
  );
  const last =
    first && follow(runs, first.id, ({ id }) => runs.findLast((run) => continues(run, id)));
  return first && last && { first, last };
};

const wokenBy = (opening: Message | undefined) =>
  opening?.delegatedCompletion?.parentRunId ?? opening?.notification?.sourceRunId;

export const runsOfTurn = (
  runs: ReadonlyArray<Run>,
  first: Run,
  openings: ReadonlyArray<Message>,
): ReadonlyArray<Run> => {
  const ids = new Set<RunId>([first.id]);
  const later = runs
    .filter(({ ordinal }) => ordinal > first.ordinal)
    .toSorted((a, b) => a.ordinal - b.ordinal);
  const theirs = later.filter((run) => {
    const source = wokenBy(openings.find(({ id }) => id === run.userMessageId));
    const belongs =
      (source !== undefined && ids.has(source)) || [...ids].some((id) => continues(run, id));
    if (belongs) ids.add(run.id);
    return belongs;
  });
  return [first, ...theirs];
};

const isAnswer = (message: Message) =>
  message.role === "assistant" &&
  message.notification === undefined &&
  message.workflowScript !== true &&
  message.text.trim() !== "";

const readAt = (item: UserItem) => item.completedAt ?? item.startedAt ?? item.updatedAt;

export const answerTo = ({
  asked,
  runs,
  items,
  messages,
  repliedAt,
}: {
  readonly asked: Message;
  readonly runs: ReadonlyArray<Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages: ReadonlyArray<Message>;
  readonly repliedAt: ReadonlyArray<DateTime.DateTime>;
}): { readonly id: MessageId; readonly text: string } | null => {
  const runOf = new Map(runs.map((run) => [run.id, run]));
  const openings = new Set(runs.map(({ userMessageId }) => userMessageId));
  const answers = new Map(messages.filter(isAnswer).map((message) => [message.id, message]));
  const inOrder = items
    .flatMap((item) => {
      const run = item.runId === null ? undefined : runOf.get(item.runId);
      return run === undefined ? [] : [{ item, run }];
    })
    .toSorted((a, b) => a.run.ordinal - b.run.ordinal || a.item.ordinal - b.item.ordinal);
  const askedAt = inOrder.findIndex(
    ({ item }) => item.type === "user_message" && item.messageId === asked.id,
  );
  const askedItem = inOrder[askedAt]?.item;

  let from: DateTime.DateTime =
    askedItem?.type === "user_message" ? readAt(askedItem) : asked.createdAt;
  let said: { readonly message: Message; readonly run: Run } | null = null;
  const isClosed = (isStretch: (at: DateTime.DateTime) => boolean) => {
    const since = said?.run.startedAt ? DateTime.max(from, said.run.startedAt) : from;
    return repliedAt.some((at) => DateTime.isGreaterThanOrEqualTo(at, since) && isStretch(at));
  };
  for (const { item, run } of inOrder.slice(askedAt + 1)) {
    if (item.type === "assistant_message" && run.status === "completed") {
      const message = answers.get(item.messageId);
      if (message !== undefined) said = { message, run };
    }
    if (item.type !== "user_message" || openings.has(item.messageId)) continue;
    if (item.status === "pending" || item.status === "cancelled") continue;
    const until = readAt(item);
    if (isClosed(DateTime.isLessThan(until))) return null;
    if (said !== null) return said.message;
    from = until;
  }
  const endedAt = runs.at(-1)?.completedAt;
  const isInTurn = endedAt ? DateTime.isLessThanOrEqualTo(endedAt) : () => true;
  return isClosed(isInTurn) ? null : (said?.message ?? null);
};
