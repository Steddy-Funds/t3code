import {
  type IsoDateTime,
  type MailId,
  mailOpenAsks,
  type MailReply,
  type MailReplyDraft,
  mailReplyHasWords,
  type MailReplyKind,
  type MailSaveDraftResult,
  type MailUserMessage,
  withoutPrediction,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

import { MailReplyClassifier } from "./MailReplyClassifier.ts";
import {
  agentMessagesOf,
  isPastUndo,
  type MailRecord,
  messagesOf,
  newestAgentSeq,
  senderKindOf,
  standsStill,
  type UserSaid,
  userSaidWith,
} from "./mailRecord.ts";
import type { HeldStanding } from "./mailStanding.ts";
import { MailStore } from "./MailStore.ts";
import { replyForSender } from "./policyAnswer.ts";

export const UNDO_TIME = Duration.seconds(10);

export const sameSubmittedReply = (
  known: UserSaid,
  { reply, kind }: Pick<MailUserMessage, "reply" | "kind">,
) =>
  Equal.equals(known.message.reply, reply) &&
  Equal.equals(known.submittedKind ?? known.message.kind, kind);

const answered = (
  record: MailRecord,
  message: MailUserMessage,
  undoUntil: IsoDateTime,
): HeldStanding => ({
  state: "held",
  outcome: "answered",
  by: message.id,
  since: message.at,
  surface: message.surface,
  undoUntil,
  before: record.standing,
});

const terminal = ({ standing }: MailRecord) =>
  standing.state === "closed" &&
  (standing.outcome === "withdrawn" || standing.outcome === "returned");

export const afterUserReply = (
  record: MailRecord,
  message: MailUserMessage,
  undoUntil: IsoDateTime,
  forSender: MailReply | null,
) => {
  if (
    forSender === null ||
    terminal(record) ||
    (message.bundle === undefined && message.kind?.is === "chat" && senderKindOf(record) !== "t3")
  )
    return {};
  return { standing: answered(record, message, undoUntil) };
};

const classifyInput = (record: MailRecord, reply: MailReply) => {
  if (terminal(record) || senderKindOf(record) === "t3") return null;
  const user = replyForSender(reply, record.policyQuestion?.question.id ?? null);
  if (user === null || !mailReplyHasWords(user)) return null;
  const parts = [user.text, ...user.comments.map(({ text }) => text)];
  if (user.action !== undefined) parts.push(user.action.label);
  return {
    title: record.envelope.draft.title,
    body: agentMessagesOf(record).at(-1)?.body ?? record.envelope.draft.body,
    questions: mailOpenAsks(messagesOf(record)).questions.map(withoutPrediction),
    reply: { answers: user.answers, text: parts.join("\n") },
  };
};

interface DraftGuess {
  readonly savedAt: IsoDateTime;
  readonly newest: number;
  readonly result: Deferred.Deferred<MailReplyKind["is"] | null>;
}

export const makeReplyKinds = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const classify = yield* MailReplyClassifier;
  const store = yield* MailStore;
  const pending = new Map<MailId, DraftGuess>();

  const guess = (record: MailRecord, reply: MailReply) =>
    Effect.suspend(() => {
      const input = classifyInput(record, reply);
      return input === null ? Effect.succeed(null) : classify(input);
    }).pipe(
      Effect.timeoutOrElse({ duration: UNDO_TIME, orElse: () => Effect.succeed(null) }),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  const forDraft = Effect.fn("MailReplyKinds.forDraft")(function* (
    record: MailRecord,
    draft: MailReplyDraft | null,
    predict: boolean,
  ): Effect.fn.Return<MailSaveDraftResult> {
    const saved = { outcome: "saved", draft } satisfies MailSaveDraftResult;
    pending.delete(record.id);
    if (!predict || draft === null || !mailReplyHasWords(draft.reply)) return saved;
    const result = yield* Deferred.make<MailReplyKind["is"] | null>();
    yield* Deferred.complete(result, guess(record, draft.reply)).pipe(Effect.forkIn(scope));
    const current = { savedAt: draft.savedAt, newest: newestAgentSeq(record), result };
    pending.set(record.id, current);
    const verdict = yield* Deferred.await(result);
    if (pending.get(record.id) !== current) return saved;
    if (verdict === null) {
      pending.delete(record.id);
      return saved;
    }
    return { ...saved, verdict };
  });

  const finish = Effect.fn("MailReplyKinds.finish")(function* (
    mailId: MailId,
    message: MailUserMessage,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const record = yield* store.load(mailId, now);
    const said = userSaidWith(record, message.id);
    if (
      said === undefined ||
      said.undoneAt !== null ||
      isPastUndo(said, now) ||
      said.message.kind?.by !== "t3" ||
      said.message.kind.is !== "chat"
    )
      return;
    const latest = record.said.findLast(standsStill) === said;
    const revised = yield* store.markAnswered(record, said);
    yield* store.update(
      revised,
      latest && record.standing.state === "open"
        ? { standing: answered(record, message, said.deliverAfter) }
        : {},
      now,
    );
  }, store.change("mailbox.replyKind"));

  const forSend = Effect.fn("MailReplyKinds.forSend")(function* (
    record: MailRecord,
    message: MailUserMessage,
  ) {
    const previous = pending.get(record.id);
    pending.delete(record.id);
    if (message.kind?.by !== "t3" || message.kind.is !== "chat" || message.bundle !== undefined) {
      return Effect.void;
    }
    const draft = previous === undefined ? null : yield* store.draft(record.id);
    const verdict =
      previous !== undefined &&
      draft?.savedAt === previous.savedAt &&
      previous.newest === newestAgentSeq(record) &&
      Equal.equals(draft.reply, message.reply)
        ? Deferred.await(previous.result)
        : guess(record, message.reply);
    return verdict.pipe(
      Effect.flatMap((kind) => (kind === "answer" ? finish(record.id, message) : Effect.void)),
      Effect.ignore,
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  return { forDraft, forSend };
});
