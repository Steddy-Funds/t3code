import {
  type IsoDateTime,
  type MailDraftVerdictInput,
  type MailId,
  type MailMessageId,
  mailOpenAsks,
  type MailReply,
  type MailReplyDraft,
  mailReplyHasWords,
  type MailReplyInput,
  type MailReplyKind,
  type MailSaveDraftResult,
  type MailUserMessage,
  withoutPrediction,
} from "@t3tools/contracts";
import { replyForSender } from "@t3tools/shared/mailReplySignedText";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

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
import type { HeldStanding, StoredStanding } from "./mailStanding.ts";
import { MailStore } from "./MailStore.ts";

export const UNDO_TIME = Duration.seconds(10);

export const sameSubmittedReply = (
  known: UserSaid,
  { lastSeen, reply, kind, basedOn, signature, policySignature }: MailReplyInput["mails"][number],
) =>
  known.message.lastSeen === lastSeen &&
  Equal.equals(known.message.reply, reply) &&
  Equal.equals(known.message.signature, signature) &&
  Equal.equals(known.message.policySignature, policySignature) &&
  Equal.equals(known.submittedKind ?? known.message.kind, kind) &&
  (known.submittedBasedOn == null
    ? basedOn === undefined
    : basedOn !== undefined && known.submittedBasedOn.value === basedOn);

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
): { readonly standing?: StoredStanding } => {
  if (terminal(record)) return {};
  const chat =
    message.bundle === undefined && message.kind?.is === "chat" && senderKindOf(record) !== "t3";
  if (forSender !== null && !chat) return { standing: answered(record, message, undoUntil) };
  const { standing } = record;
  if (standing.state === "delayed") {
    return {
      standing: { state: "open", undoDelay: { by: message.id, undoUntil, until: standing.until } },
    };
  }
  if (
    chat &&
    (standing.state === "held" || standing.state === "closed") &&
    standing.outcome === "answered"
  ) {
    return {
      standing: { state: "open", undoAnswer: { by: message.id, undoUntil, before: standing } },
    };
  }
  return {};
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
  readonly result: Fiber.Fiber<MailReplyKind["is"] | null>;
}

const verdictOf = ({ result }: DraftGuess) =>
  Fiber.await(result).pipe(Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : null)));

export const makeReplyKinds = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const classify = yield* MailReplyClassifier;
  const store = yield* MailStore;
  const oneAtATime = yield* Semaphore.make(1);
  const pending = new Map<MailId, DraftGuess>();
  const sent = new Map<MailMessageId, Fiber.Fiber<void>>();

  const guess = (record: MailRecord, reply: MailReply) =>
    Effect.suspend(() => {
      const input = classifyInput(record, reply);
      return input === null ? Effect.succeed(null) : classify(input);
    }).pipe(
      oneAtATime.withPermits(1),
      Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.succeed(null) }),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  const forDraft = Effect.fn("MailReplyKinds.forDraft")(function* (
    record: MailRecord,
    draft: MailReplyDraft | null,
    predict: boolean,
  ): Effect.fn.Return<MailSaveDraftResult> {
    const saved = { outcome: "saved", draft } satisfies MailSaveDraftResult;
    pending.get(record.id)?.result.interruptUnsafe();
    pending.delete(record.id);
    if (!predict || draft === null || !mailReplyHasWords(draft.reply)) return saved;
    const result = yield* guess(record, draft.reply).pipe(Effect.forkIn(scope));
    pending.set(record.id, { savedAt: draft.savedAt, newest: newestAgentSeq(record), result });
    return saved;
  });

  const draftVerdict = Effect.fn("MailReplyKinds.draftVerdict")(function* ({
    mailId,
    savedAt,
  }: MailDraftVerdictInput) {
    const current = pending.get(mailId);
    if (!current || current.savedAt !== savedAt) return null;
    const verdict = yield* verdictOf(current);
    return pending.get(mailId) === current ? verdict : null;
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
    const needsVerdict =
      message.kind?.by === "t3" && message.kind.is === "chat" && message.bundle === undefined;
    const draft = previous === undefined || !needsVerdict ? null : yield* store.draft(record.id);
    const matches =
      previous !== undefined &&
      draft?.savedAt === previous.savedAt &&
      previous.newest === newestAgentSeq(record) &&
      Equal.equals(draft.reply, message.reply);
    return Effect.gen(function* () {
      if (pending.get(record.id) === previous) pending.delete(record.id);
      if (!matches) previous?.result.interruptUnsafe();
      if (!needsVerdict) return;
      const verdict = matches
        ? verdictOf(previous).pipe(Effect.onInterrupt(() => Fiber.interrupt(previous.result)))
        : guess(record, message.reply);
      const fiber = yield* verdict.pipe(
        Effect.flatMap((kind) => (kind === "answer" ? finish(record.id, message) : Effect.void)),
        Effect.ignore,
        Effect.forkIn(scope),
      );
      sent.set(message.id, fiber);
      fiber.addObserver(() => sent.delete(message.id));
    });
  });

  const undo = (id: MailMessageId) => Effect.sync(() => sent.get(id)?.interruptUnsafe());

  return { forDraft, forSend, draftVerdict, undo };
});
