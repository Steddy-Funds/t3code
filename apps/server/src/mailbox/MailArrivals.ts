import {
  type AuthSessionId,
  type IsoDateTime,
  MailAlreadyClosedError,
  type MailAnswersRequest,
  type MailAnswersResponse,
  type MailArrival,
  type MailboxStorageError,
  type MailDeliverRequest,
  type MailDeliverResponse,
  type MailDoneRefusalReason,
  type MailDoneRequest,
  type MailDoneResponse,
  type MailFileHash,
  type MailFileProgress,
  type MailId,
  type MailKey,
  MailMessageId,
  MailMessageIdReusedError,
  MailNotFoundError,
  type MailOrigin,
  type MailWithdrawResponse,
  MailReplyRefusedError,
  type MailWithdrawRequest,
  mailWriteBackProblem,
  type MailWriteBackRequest,
  type MailWriteBackResponse,
} from "@t3tools/contracts";
import { replyForSender } from "@t3tools/shared/mailReplySignedText";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Stream from "effect/Stream";

import * as StillCopies from "../htmlRender/StillCopies.ts";
import type { StoredMailFile } from "./Mailbox.ts";
import * as MailFiles from "./MailFiles.ts";
import { withoutFalseIcon } from "./mailIcon.ts";
import { mailKeyHashOf, sameMailKey } from "./mailKey.ts";
import {
  agentMessagesOf,
  agentPagesOf,
  agentPanelsOf,
  isPastUndo,
  type MailRecord,
  senderKindOf,
  standsStill,
  type UserSaid,
  userSaidWith,
  waitingOnAgent,
} from "./mailRecord.ts";
import * as MailStore from "./MailStore.ts";

type Refused = MailNotFoundError | MailboxStorageError;

export class MailArrivals extends Context.Service<
  MailArrivals,
  {
    readonly deliver: (
      input: MailDeliverRequest & {
        readonly arrivedOver: MailOrigin["arrivedOver"];
        readonly sessionId?: AuthSessionId;
      },
    ) => Effect.Effect<MailDeliverResponse, MailMessageIdReusedError | Refused>;
    readonly writeBack: (
      input: MailWriteBackRequest,
    ) => Effect.Effect<
      MailWriteBackResponse,
      MailMessageIdReusedError | MailAlreadyClosedError | MailReplyRefusedError | Refused
    >;
    readonly answers: (
      input: MailAnswersRequest,
    ) => Effect.Effect<MailAnswersResponse, MailboxStorageError>;
    readonly withdraw: (input: MailWithdrawRequest) => Effect.Effect<MailWithdrawResponse, Refused>;
    readonly done: (input: MailDoneRequest) => Effect.Effect<MailDoneResponse, Refused>;
    readonly receiveFile: (input: {
      readonly mailId: MailId;
      readonly key: MailKey;
      readonly sha256: MailFileHash;
      readonly offset: number;
      readonly body: Stream.Stream<Uint8Array, unknown>;
    }) => Effect.Effect<
      MailFileProgress | null,
      MailFiles.MailFileOffsetError | MailFiles.MailFileSpoiltError | Refused
    >;
    readonly adoptFile: (input: {
      readonly mailId: MailId;
      readonly key: MailKey;
      readonly sha256: MailFileHash;
      readonly path: string;
    }) => Effect.Effect<MailFileProgress | null, Refused>;
    readonly userFile: (input: {
      readonly mailId: MailId;
      readonly key: MailKey;
      readonly sha256: MailFileHash;
    }) => Effect.Effect<StoredMailFile | null, Refused>;
  }
>()("t3/mailbox/MailArrivals") {}

const isThreadGone = (arrival: MailArrival | null) =>
  arrival?.reached === "nobody" && arrival.reason === "thread_deleted";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const seriesKey = (sessionId: AuthSessionId | null, series: string) =>
  new TextEncoder().encode(JSON.stringify([sessionId, series]));

const make = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
  const files = yield* MailFiles.MailFiles;
  const stillCopies = yield* StillCopies.StillCopies;
  const digest = yield* Digest.Digest;
  const hashOf = (key: MailKey) =>
    mailKeyHashOf(key).pipe(Effect.provideService(Digest.Digest, digest));

  const loadWithKey = Effect.fn("MailArrivals.loadWithKey")(function* (
    mailId: MailId,
    keyHash: string,
    now: IsoDateTime,
  ) {
    const record = yield* store.load(mailId, now);
    return sameMailKey(record.keyHash, keyHash) ? record : yield* new MailNotFoundError({ mailId });
  });

  const deliver: MailArrivals["Service"]["deliver"] = Effect.fn("MailArrivals.deliver")(function* ({
    envelope: { series, ...sent },
    key,
    arrivedOver,
    sessionId,
  }) {
    const senderId = arrivedOver.via === "this_machine" ? null : sessionId;
    const scopedSeries =
      series &&
      senderId !== undefined &&
      sent.from.origin === "t3" &&
      !sent.from.thread &&
      sent.draft.kind === "reminder" &&
      sent.draft.deliverAt
        ? yield* digest.digestHex(Digest.sha256, seriesKey(senderId, series))
        : undefined;
    const envelope = {
      ...sent,
      from: withoutFalseIcon(sent.from),
      ...(scopedSeries && { series: scopedSeries }),
    };
    const { id: mailId, from } = envelope;
    const keyHash = yield* hashOf(key);
    const { project, ...sender } = from;
    const claimed = {
      ...sender,
      ...(project === undefined ? {} : { project: { title: project.title } }),
    };
    const now = yield* nowIso;
    yield* Effect.gen(function* () {
      const holder = yield* store.mailOfMessage(MailMessageId.make(mailId));
      if (holder === null) {
        const origin = { arrivedOver, claimed };
        return yield* store.insert({ envelope, keyHash, origin, now });
      }
      if (holder !== mailId) return yield* new MailNotFoundError({ mailId });
      yield* loadWithKey(mailId, keyHash, now);
    }).pipe(store.change("mailbox.deliver"));
    return { files: yield* files.progressOf(mailId, envelope.files) };
  });

  const writeBack: MailArrivals["Service"]["writeBack"] = Effect.fn("MailArrivals.writeBack")(
    function* ({ mailId, key, message, files: attached }) {
      const keyHash = yield* hashOf(key);
      const now = yield* nowIso;
      const result = yield* Effect.gen(function* () {
        const record = yield* store.deliverDueReply(yield* loadWithKey(mailId, keyHash, now), now);
        const replies = agentMessagesOf(record);
        const reply = { ...message, files: attached };
        const { id } = reply;
        if ((yield* store.mailOfMessage(id)) !== null) {
          const known = replies.find((said) => said.id === id);
          const scheduled = yield* store.scheduled(mailId, id);
          if (scheduled !== null && Equal.equals(scheduled, reply)) {
            if (known !== undefined) return { seq: known.seq, postedAt: known.at };
            return {
              seq: null,
              disposition: record.waitingReply?.id === id ? "waiting" : "cancelled",
            } as const;
          }
          if (
            scheduled === null &&
            known !== undefined &&
            Equal.equals(known, { ...reply, by: "agent", seq: known.seq })
          ) {
            return { seq: known.seq };
          }
          return yield* new MailMessageIdReusedError({ mailId, messageId: id });
        }
        const { standing } = record;
        if (
          standing.state === "closed" &&
          (standing.outcome === "withdrawn" || standing.outcome === "returned")
        ) {
          return yield* new MailAlreadyClosedError({ mailId, outcome: standing.outcome });
        }
        const problem = mailWriteBackProblem(replies, reply);
        if (problem !== null) return yield* new MailReplyRefusedError({ mailId, problem });
        let current = record;
        if (reply.deliverAt !== undefined) {
          current = yield* store.update(
            record,
            { waitingReply: { ...reply, deliverAt: reply.deliverAt } },
            now,
          );
          if (reply.deliverAt > now) return { seq: null, disposition: "waiting" } as const;
        }
        const { seq, disposition } = yield* store.postReply(current, reply, now);
        return { seq, disposition, ...(reply.deliverAt === undefined ? {} : { postedAt: now }) };
      }).pipe(store.change("mailbox.writeBack"));
      return { ...result, files: yield* files.progressOf(mailId, attached) };
    },
  );

  const takeArrival = Effect.fn("MailArrivals.takeArrival")(function* (
    { mailId, messageId, arrival }: MailAnswersRequest["arrivals"][number],
    keyHash: string,
    now: IsoDateTime,
  ) {
    const record = yield* loadWithKey(mailId, keyHash, now);
    const said = userSaidWith(record, messageId);
    if (said === undefined || said.arrival !== null) return;
    const recorded = yield* store.recordArrival(record, messageId, arrival);
    const { standing } = record;
    const endedChat =
      standing.state === "open" &&
      waitingOnAgent(record) !== undefined &&
      waitingOnAgent(recorded) === undefined;
    const comesBack =
      isThreadGone(arrival) &&
      !record.said.some((each) => each.by === "user" && isThreadGone(each.arrival)) &&
      (((standing.state === "held" || standing.state === "closed") &&
        standing.outcome === "answered") ||
        endedChat);
    yield* store.update(
      recorded,
      comesBack
        ? { standing: { state: "open" }, queuedAt: now, opened: false }
        : endedChat && arrival.reached === "moved_thread"
          ? { standing: { state: "closed", outcome: "answered", closedAt: now } }
          : {},
      now,
    );
    yield* store.event(mailId, "delivered", now, { messageId });
  });

  const takeWait = Effect.fn("MailArrivals.takeWait")(function* (
    { mailId, messageId, wait }: NonNullable<MailAnswersRequest["waits"]>[number],
    keyHash: string,
    now: IsoDateTime,
  ) {
    const record = yield* loadWithKey(mailId, keyHash, now);
    const held = userSaidWith(record, messageId);
    if (held?.arrival !== null) return;
    yield* store.recordWait(messageId, wait);
    const said = record.said.map((each) => (each === held ? { ...held, wait } : each));
    yield* store.update({ ...record, said }, {}, now);
  });

  const handOut = Effect.fn("MailArrivals.handOut")(function* (
    asks: ReadonlyArray<MailStore.MailAsk>,
    takesSignatures: boolean,
  ) {
    const now = yield* nowIso;
    return yield* Effect.gen(function* () {
      const news = yield* store.answers(asks, now, takesSignatures);
      yield* store.markHandedOut(
        news.mails.flatMap(({ messages }) => messages.map(({ id }) => id)),
        now,
      );
      for (const { mailId, closing } of news.mails) {
        if (closing === null) continue;
        const record: MailRecord | null = yield* store
          .load(mailId, now)
          .pipe(Effect.catchTags({ MailNotFoundError: () => Effect.succeed(null) }));
        if (record !== null && record.stored !== record.standing) {
          yield* store.update(record, {}, now);
        }
      }
      return news;
    }).pipe(store.change("mailbox.answers"));
  });

  const answers: MailArrivals["Service"]["answers"] = Effect.fn("MailArrivals.answers")(function* ({
    asks,
    arrivals,
    waits = [],
    takesSignatures = false,
    waitSeconds,
  }) {
    const hashed = yield* Effect.forEach(asks, ({ key, ...ask }) =>
      Effect.map(hashOf(key), (keyHash) => ({ ...ask, keyHash })),
    );
    const reported = yield* Effect.forEach(arrivals, ({ key, ...arrived }) =>
      Effect.map(hashOf(key), (keyHash) => ({ ...arrived, key, keyHash })),
    );
    const waiting = yield* Effect.forEach(waits, ({ key, ...held }) =>
      Effect.map(hashOf(key), (keyHash) => ({ ...held, key, keyHash })),
    );
    if (reported.length > 0 || waiting.length > 0) {
      const now = yield* nowIso;
      yield* Effect.forEach(
        [
          ...waiting.map((held) => takeWait(held, held.keyHash, now)),
          ...reported.map((arrived) => takeArrival(arrived, arrived.keyHash, now)),
        ],
        Effect.catchTags({ MailNotFoundError: () => Effect.void }),
        { discard: true },
      ).pipe(store.change("mailbox.arrivals"));
    }
    const tookWaits = waiting.length > 0 ? { tookWaits: true } : {};
    const waitUntil = DateTime.addDuration(yield* DateTime.now, Duration.seconds(waitSeconds));
    const subscription = yield* store.changes;
    while (true) {
      const at = yield* nowIso;
      const { news, next } = yield* Effect.all({
        news: store.answers(hashed, at, takesSignatures),
        next: store.nextDelivery(at),
      }).pipe(store.read("mailbox.answers"));
      if (news.mails.length > 0)
        return { ...(yield* handOut(hashed, takesSignatures)), ...tookWaits };
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const left = DateTime.toEpochMillis(waitUntil) - now;
      if (news.notFound.length > 0 || left <= 0) return { ...news, ...tookWaits };
      const untilNext = next === null ? left : Date.parse(next) - now;
      if (untilNext <= 0) continue;
      yield* Effect.raceFirst(
        PubSub.take(subscription),
        Effect.sleep(Duration.millis(Math.min(left, untilNext))),
      );
    }
  }, Effect.scoped);

  const withdraw: MailArrivals["Service"]["withdraw"] = Effect.fn("MailArrivals.withdraw")(
    function* ({ mailId, key, waitingReplyId, onlyIfNotDue, ...why }) {
      const keyHash = yield* hashOf(key);
      return yield* Effect.gen(function* () {
        const now = yield* nowIso;
        const record = yield* loadWithKey(mailId, keyHash, now);
        const { standing, waitingReply } = record;
        if (onlyIfNotDue && standing.state !== "not_due") {
          if (
            standing.state === "closed" &&
            standing.outcome === "withdrawn" &&
            record.envelope.draft.deliverAt &&
            standing.closedAt < record.envelope.draft.deliverAt
          ) {
            return { outcome: "withdrawn" } as const;
          }
          return { outcome: "already_due" } as const;
        }
        const cancelled = waitingReply === null ? {} : { cancelledReplyId: waitingReply.id };
        const posted =
          waitingReplyId === undefined
            ? undefined
            : agentMessagesOf(record).find(({ id }) => id === waitingReplyId);
        const postedReply = posted ? { postedReply: { seq: posted.seq, postedAt: posted.at } } : {};
        if (standing.state === "held" || standing.state === "closed") {
          if (
            waitingReply === null &&
            waitingReplyId !== undefined &&
            !posted &&
            (yield* store.scheduled(mailId, waitingReplyId)) !== null
          ) {
            return { outcome: standing.outcome, cancelledReplyId: waitingReplyId };
          }
          if (waitingReply !== null) yield* store.update(record, { waitingReply: null }, now);
          return { outcome: standing.outcome, ...cancelled, ...postedReply };
        }
        yield* store.update(
          record,
          { standing: { state: "closed", outcome: "withdrawn", closedAt: now, ...why } },
          now,
        );
        yield* store.event(mailId, "withdrawn", now);
        return { outcome: "withdrawn", ...cancelled, ...postedReply } as const;
      }).pipe(store.change("mailbox.withdraw"));
    },
  );

  const done: MailArrivals["Service"]["done"] = Effect.fn("MailArrivals.done")(function* ({
    mailId,
    key,
    after,
  }) {
    const keyHash = yield* hashOf(key);
    const { response, changed } = yield* Effect.gen(function* () {
      const now = yield* nowIso;
      const loaded = yield* loadWithKey(mailId, keyHash, now);
      const record = yield* store.deliverDueReply(loaded, now);
      const delivered = record !== loaded;
      const { standing } = record;
      const refused = (reason: MailDoneRefusalReason, message: string) => ({
        response: { outcome: "refused", reason, message } as const,
        changed: delivered,
      });
      if (
        standing.state === "closed" &&
        standing.outcome === "answered" &&
        standing.closedBy === "agent"
      ) {
        if (record.waitingReply !== null) {
          return refused(
            "waiting_reply",
            "This mail has a scheduled reply waiting to be delivered; use `withdraw` to cancel it.",
          );
        }
        if ((yield* store.draft(mailId)) !== null) {
          return refused(
            "user_has_draft",
            "The user is writing a draft in this mail; leave it open for them.",
          );
        }
        return {
          response: { outcome: "done", closedAt: standing.closedAt } as const,
          changed: delivered,
        };
      }
      switch (standing.state) {
        case "not_due":
          return refused(
            "not_due",
            "This mail hasn't been delivered to the user yet; use `withdraw` to take it back.",
          );
        case "incoming":
          return refused(
            "incoming",
            "This mail hasn't reached the user yet; use `withdraw` to take it back.",
          );
        case "delayed":
          return refused("delayed", "This mail is put off until later.");
        case "held":
          return refused(
            "held_undo",
            standing.outcome === "done"
              ? "The user just marked this mail Done (still held for Undo)."
              : "The user's answer is still held for Undo.",
          );
        case "closed":
          switch (standing.outcome) {
            case "answered":
              return refused("already_answered", "This mail is already answered.");
            case "done":
              return refused("already_done", "The user already marked this mail Done.");
            case "withdrawn":
              return refused("already_withdrawn", "This mail was already withdrawn.");
            case "returned":
              return refused("already_returned", "This mail was already returned by the screener.");
          }
        case "open":
          break;
      }
      if (record.waitingReply !== null) {
        return refused(
          "waiting_reply",
          "This mail has a scheduled reply waiting to be delivered; use `withdraw` to cancel it.",
        );
      }
      const policyQuestionId = record.policyQuestion?.question.id ?? null;
      const userMessages = record.said.filter(
        (each): each is UserSaid =>
          each.by === "user" &&
          each.undoneAt === null &&
          replyForSender(each.message.reply, policyQuestionId) !== null,
      );
      if (userMessages.some((each) => !isPastUndo(each, now))) {
        return refused("held_undo", "The user's latest message is still held for Undo.");
      }
      if (waitingOnAgent(record) === undefined) {
        return refused(
          "agent_unanswered",
          "Your message or question in this mail is still unanswered; use `withdraw` to take it back.",
        );
      }
      if (userMessages.some((each) => each.message.seq > after)) {
        return refused(
          "user_wrote_since",
          "The user wrote again since you last read this mail. Read it first.",
        );
      }
      if ((yield* store.draft(mailId)) !== null) {
        return refused("user_has_draft", "The user has an unsent draft in this mail.");
      }
      yield* store.update(
        record,
        { standing: { state: "closed", outcome: "answered", closedAt: now, closedBy: "agent" } },
        now,
        { announces: false },
      );
      yield* store.event(mailId, "done", now);
      return { response: { outcome: "done", closedAt: now } as const, changed: true };
    }).pipe(store.keep("mailbox.done"));
    if (changed) yield* store.signal;
    return response;
  });

  const messagesWithUploads = (record: MailRecord) =>
    record.waitingReply === null
      ? agentMessagesOf(record)
      : [...agentMessagesOf(record), record.waitingReply];

  const agentFileOf = Effect.fn("MailArrivals.agentFileOf")(function* ({
    mailId,
    key,
    sha256,
  }: {
    readonly mailId: MailId;
    readonly key: MailKey;
    readonly sha256: MailFileHash;
  }) {
    const keyHash = yield* hashOf(key);
    const now = yield* nowIso;
    const record = yield* loadWithKey(mailId, keyHash, now).pipe(store.read("mailbox.agentFile"));
    return messagesWithUploads(record)
      .flatMap((said) => said.files)
      .find((file) => file.sha256 === sha256);
  });

  const drawPagesOnceWhole = Effect.fn("MailArrivals.drawPagesOnceWhole")(function* (
    record: MailRecord,
  ) {
    if (senderKindOf(record) === "external") return;
    const messages = messagesWithUploads(record);
    const pages = messages.flatMap(agentPagesOf);
    if (pages.length === 0) return;
    const attached = messages.flatMap((said) => said.files);
    const here = yield* Effect.forEach(attached, ({ sha256 }) => files.isHere(sha256));
    if (!here.every(Boolean)) return;
    const panels = new Set(messages.flatMap(agentPanelsOf).map(({ sha256 }) => sha256));
    yield* Effect.forEach(
      pages,
      ({ sha256 }) =>
        stillCopies.draw(files.pathOf(sha256), panels.has(sha256) ? "mail-panel" : "mail"),
      { discard: true },
    );
  });

  const fileArrived = Effect.fn("MailArrivals.fileArrived")(function* (mailId: MailId) {
    const now = yield* nowIso;
    const record = yield* store.load(mailId, now).pipe(
      Effect.tap((record) => store.update(record, {}, now)),
      store.change("mailbox.fileArrived"),
    );
    yield* drawPagesOnceWhole(record);
  });

  const receiveFile: MailArrivals["Service"]["receiveFile"] = Effect.fn("MailArrivals.receiveFile")(
    function* ({ mailId, key, sha256, offset, body }) {
      const file = yield* agentFileOf({ mailId, key, sha256 });
      if (file === undefined) return null;
      const progress = yield* files.receive({ mailId, file, offset, body });
      if (progress.state === "here") yield* fileArrived(mailId);
      return progress;
    },
  );

  const adoptFile: MailArrivals["Service"]["adoptFile"] = Effect.fn("MailArrivals.adoptFile")(
    function* ({ mailId, key, sha256, path }) {
      const file = yield* agentFileOf({ mailId, key, sha256 });
      if (file === undefined) return null;
      yield* files.adopt(sha256, path);
      yield* fileArrived(mailId);
      return { sha256, state: "here", receivedBytes: file.bytes };
    },
  );

  const userFile: MailArrivals["Service"]["userFile"] = Effect.fn("MailArrivals.userFile")(
    function* ({ mailId, key, sha256 }) {
      const keyHash = yield* hashOf(key);
      const now = yield* nowIso;
      const record = yield* loadWithKey(mailId, keyHash, now).pipe(store.read("mailbox.userFile"));
      const found = record.said
        .flatMap((said) =>
          said.by === "user" && standsStill(said) && said.handedOutAt !== null
            ? said.message.reply.files
            : [],
        )
        .find((file) => file.sha256 === sha256);
      if (found === undefined || !(yield* files.isHere(sha256))) return null;
      return { path: files.pathOf(sha256), fileName: found.name, mimeType: found.mimeType };
    },
  );

  return MailArrivals.of({
    deliver,
    writeBack,
    answers,
    withdraw,
    done,
    receiveFile,
    adoptFile,
    userFile,
  });
});

export const layer = Layer.effect(MailArrivals, make);
