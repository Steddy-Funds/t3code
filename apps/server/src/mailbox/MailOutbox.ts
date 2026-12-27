import {
  type AuthSessionId,
  type EnvironmentId,
  type IsoDateTime,
  type MailAgentMessage,
  MailAlreadyClosedError,
  type MailboxNotAvailableError,
  MailboxStorageError,
  MailboxUnreachableError,
  type MailClosing,
  type MailDelivery,
  MailDraft,
  MailId,
  MailKey,
  type MailKind,
  MailMessageId,
  MailNotFoundError,
  type MailReplyDisposition,
  MailSaidDraft,
  type MailStuck,
  type MailUserMessage,
  MailWithdrawReason,
  type MailWithdrawRequest,
  type MailWithdrawResponse,
  mailWriteBackProblem,
  OrchestratorMcpClientRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import { keepDelivering } from "./deliveryLoop.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as MailCarriers from "./MailCarriers.ts";
import type { Rows } from "./mailDatabase.ts";
import { MailDraftRefusedError, type MailFileUnreadableError, packDraft } from "./mailPacking.ts";
import { deliveryOf } from "./mailRecord.ts";
import { mailSenderOf, withTheirTitles } from "./mailSender.ts";
import * as OutboxFiles from "./OutboxFiles.ts";
import * as OutboxStore from "./OutboxStore.ts";

export { MailDraftRefusedError, MailFileUnreadableError } from "./mailPacking.ts";

export class MailRequestReusedError extends Schema.TaggedError<MailRequestReusedError>()(
  "MailRequestReusedError",
  { clientRequestId: OrchestratorMcpClientRequestId },
) {
  override get message() {
    return `Nothing was sent: the clientRequestId "${this.clientRequestId}" belongs to another mail or message of yours. Reuse one only to retry the same call.`;
  }
}

export class MailDoneRefusedError extends Schema.TaggedError<MailDoneRefusedError>()(
  "MailDoneRefusedError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return this.problem;
  }
}

export type MailCaller =
  | { readonly origin: "internal"; readonly threadId: ThreadId }
  | {
      readonly origin: "external";
      readonly sessionId: AuthSessionId;
      readonly client: string;
    };

export type OutboxCaller =
  | MailCaller
  | { readonly origin: "t3"; readonly threadId: ThreadId | null };

export type SentMailState =
  | { readonly state: "queued"; readonly stuck: MailStuck["reason"] | null }
  | {
      readonly state: "scheduled";
      readonly deliverAt: IsoDateTime;
      readonly atMailbox: boolean;
    }
  | { readonly state: "open" }
  | { readonly state: "waiting"; readonly deliverAt: IsoDateTime; readonly atMailbox: true }
  | { readonly state: Exclude<MailReplyDisposition, "open" | "waiting"> | "accepted" | "refused" }
  | { readonly state: "answered" }
  | { readonly state: "closed"; readonly closing: MailClosing };

export type SentMailMessage =
  | (Omit<MailAgentMessage, "seq"> & { readonly seq: number | null })
  | (MailUserMessage & { readonly delivery: MailDelivery });

export interface SentMail {
  readonly id: MailId;
  readonly title: string;
  readonly kind: MailKind;
  readonly sentAt: IsoDateTime;
  readonly mailbox: EnvironmentId;
  readonly mailboxName?: string;
  readonly waitingReply?: NonNullable<ReturnType<typeof OutboxStore.waitingReplyOf>>;
  readonly cancelledReplyId?: MailMessageId;
  readonly status: SentMailState;
}

export interface SentMailDetail extends SentMail {
  readonly messages: ReadonlyArray<SentMailMessage>;
}

type OutboxError = MailboxNotAvailableError | MailboxStorageError;
type WriteError =
  | MailDraftRefusedError
  | MailFileUnreadableError
  | MailRequestReusedError
  | OutboxError;

export class MailOutbox extends Context.Service<
  MailOutbox,
  {
    readonly send: (input: {
      readonly caller: MailCaller;
      readonly draft: MailDraft;
      readonly clientRequestId?: typeof OrchestratorMcpClientRequestId.Type;
    }) => Effect.Effect<SentMail, WriteError>;
    readonly reply: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
      readonly said: MailSaidDraft;
      readonly waitForMailbox?: boolean;
      readonly clientRequestId?: typeof OrchestratorMcpClientRequestId.Type;
    }) => Effect.Effect<SentMail, MailNotFoundError | MailAlreadyClosedError | WriteError>;
    readonly list: (input: {
      readonly caller: MailCaller;
    }) => Effect.Effect<ReadonlyArray<SentMail>, OutboxError>;
    readonly read: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
    }) => Effect.Effect<SentMailDetail, MailNotFoundError | OutboxError>;
    readonly withdraw: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
      readonly reason?: string;
    }) => Effect.Effect<
      SentMail,
      | MailDraftRefusedError
      | MailNotFoundError
      | MailAlreadyClosedError
      | MailboxUnreachableError
      | OutboxError
    >;
    readonly done: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
    }) => Effect.Effect<SentMail, MailNotFoundError | MailDoneRefusedError | OutboxError>;
  }
>()("t3/mailbox/MailOutbox") {}

export interface MailFromT3Ref {
  readonly threadId: ThreadId | null;
  readonly key: string;
}

export class MailFromT3 extends Context.Service<
  MailFromT3,
  {
    readonly send: (
      input: MailFromT3Ref & { readonly draft: MailDraft },
    ) => Effect.Effect<SentMail, MailDraftRefusedError | MailFileUnreadableError | OutboxError>;
    readonly withdraw: (
      ref: MailFromT3Ref,
    ) => Effect.Effect<void, MailboxUnreachableError | OutboxError>;
    readonly schedule: (
      slot: OutboxStore.DailySchedule,
      draft: (MailDraft & { readonly deliverAt: IsoDateTime }) | null,
    ) => Effect.Effect<
      void,
      MailDraftRefusedError | MailFileUnreadableError | MailboxUnreachableError | OutboxError
    >;
    readonly open: Effect.Effect<ReadonlyArray<MailFromT3Ref>, OutboxError>;
  }
>()("t3/mailbox/MailOutbox/MailFromT3") {}

type RequestId = typeof OrchestratorMcpClientRequestId.Type;

const refusedDraft = Effect.mapError(
  (error: Schema.SchemaError) => new MailDraftRefusedError({ problem: error.message }),
);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const SENT_ONCE = { from: "t3" };

const encodeDraft = Schema.encodeEffect(MailDraft);
const decodeReason = Schema.decodeEffect(MailWithdrawReason);
const encodeSaid = Schema.encodeEffect(MailSaidDraft);
const decodeKey = Schema.decodeUnknownEffect(MailKey);

const statusOf = (
  mail: OutboxStore.OutgoingMail,
  said: ReadonlyArray<OutboxStore.OutboxSaid>,
  stuck: MailStuck["reason"] | null,
  now: IsoDateTime,
): SentMailState => {
  const { deliverAt } = mail.envelope.draft;
  const isLater = deliverAt !== undefined && deliverAt > now;
  if (mail.lostAt !== null) return { state: "queued", stuck: "mail_not_found" };
  if (mail.closing !== null) return { state: "closed", closing: mail.closing };
  if (mail.deliveredAt === null) {
    return isLater
      ? { state: "scheduled", deliverAt, atMailbox: false }
      : { state: "queued", stuck };
  }
  if (isLater) return { state: "scheduled", deliverAt, atMailbox: true };
  const waits = said.some(
    (each) => each.by === "agent" && each.deliveredAt === null && each.refusedAt === null,
  );
  if (waits) return { state: "queued", stuck };
  if (mail.agentDone?.state === "pending") return { state: "queued", stuck };
  return { state: said.at(-1)?.by === "user" ? "answered" : "open" };
};

const messageOf = (said: OutboxStore.OutboxSaid): SentMailMessage =>
  said.by === "agent"
    ? { ...said.message, seq: said.seq }
    : { ...said.message, delivery: deliveryOf(said) };

const replyStatus = (
  reply: OutboxStore.OutgoingSaid,
  stuck: MailStuck["reason"] | null,
): SentMailState => {
  if (reply.disposition === "cancelled") return { state: "cancelled" };
  if (reply.refusedAt !== null) return { state: "refused" };
  if (reply.deliveredAt === null) {
    return {
      state: "queued",
      stuck: stuck === "mailbox_too_old" && reply.message.deliverAt === undefined ? null : stuck,
    };
  }
  if (reply.disposition === "waiting") {
    return { state: "waiting", deliverAt: reply.message.deliverAt!, atMailbox: true };
  }
  return { state: reply.disposition ?? "accepted" };
};

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const files = yield* OutboxFiles.OutboxFiles;
  const carriers = yield* MailCarriers.MailCarriers;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<
    Effect.Services<ReturnType<typeof mailSenderOf>> | Effect.Services<ReturnType<typeof packDraft>>
  >();

  const mailboxNow = settings.getSettings.pipe(
    Effect.map(({ mailbox }) => mailbox.environmentId),
    Effect.mapError((cause) => new MailboxStorageError({ operation: "outbox.settings", cause })),
    Effect.filterOrElse(Predicate.isNotNullish, () => environment.getEnvironmentId),
  );

  const shown = Effect.fn("MailOutbox.shown")(function* (
    mail: OutboxStore.OutgoingMail,
    now: IsoDateTime,
  ) {
    const all = yield* store.said(mail.id);
    const said = all.filter(OutboxStore.inConversation);
    const waitingReply = OutboxStore.waitingReplyOf(all);
    const { title, kind } = mail.envelope.draft;
    const sent: SentMail = {
      id: mail.id,
      title,
      kind,
      sentAt: mail.envelope.sentAt,
      mailbox: mail.mailbox,
      mailboxName: mail.mailbox === carriers.here ? "this machine" : mail.mailboxName,
      ...(waitingReply === undefined ? {} : { waitingReply }),
      status: statusOf(mail, said, store.stuckReason(mail.mailbox), now),
    };
    return { sent, said, all };
  });

  const own = Effect.fn("MailOutbox.own")(function* (caller: OutboxCaller, mailId: MailId) {
    return (yield* store.mailOf(caller, mailId)) ?? (yield* new MailNotFoundError({ mailId }));
  });

  const sentMail = Effect.fn("MailOutbox.sentMail")(function* (
    caller: OutboxCaller,
    mailId: MailId,
  ) {
    return (yield* shown(yield* own(caller, mailId), yield* nowIso)).sent;
  });

  const requestOf = (clientRequestId: RequestId | undefined, content: unknown) =>
    clientRequestId === undefined ? null : { id: clientRequestId, content };

  const answeredBefore = Effect.fn("MailOutbox.answeredBefore")(function* (
    caller: OutboxCaller,
    request: ReturnType<typeof requestOf>,
  ) {
    if (request === null) return null;
    const before = yield* store.requestOf(caller, request.id);
    if (before === null) return null;
    return Equal.equals(before.content, request.content)
      ? { mailId: before.mailId, messageId: before.messageId }
      : yield* new MailRequestReusedError({ clientRequestId: request.id });
  });

  const once = Effect.fn("MailOutbox.once")(function* <Unwritten, Refused, Needed>({
    caller,
    clientRequestId,
    content,
    write,
  }: {
    readonly caller: OutboxCaller;
    readonly clientRequestId: RequestId | undefined;
    readonly content: unknown;
    readonly write: (
      messageId: MailMessageId,
      request: OutboxStore.OutboxRequest | null,
    ) => Effect.Effect<Rows<MailId, Refused>, Unwritten, Needed>;
  }) {
    const request = requestOf(clientRequestId, content);
    const known = yield* answeredBefore(caller, request).pipe(store.read("outbox.request"));
    if (known !== null) return known;
    const messageId = MailMessageId.make(yield* random.uuidV4());
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const insert = yield* restore(write(messageId, request));
        const written = yield* Effect.gen(function* () {
          const before = yield* answeredBefore(caller, request);
          return before === null ? { mailId: yield* insert, messageId } : before;
        }).pipe(store.change("outbox.write"));
        if (written.messageId !== messageId) yield* files.drop(messageId);
        return written;
      }).pipe(Effect.onError(() => files.drop(messageId))),
    );
  });

  const sendAs = Effect.fn("MailOutbox.sendAs")(function* ({
    schedule,
    caller,
    draft,
    clientRequestId,
    content,
  }: {
    readonly schedule?: OutboxStore.DailySchedule;
    readonly caller: OutboxCaller;
    readonly draft: MailDraft;
    readonly clientRequestId: RequestId | undefined;
    readonly content: unknown;
  }) {
    const { mailId } = yield* once({
      caller,
      clientRequestId,
      content,
      write: Effect.fnUntraced(function* (messageId, request) {
        const { said, files, paths } = yield* packDraft(messageId, draft);
        const mailbox = yield* mailboxNow;
        const name = yield* carriers.nameOf(mailbox);
        const from = yield* mailSenderOf(caller).pipe(
          Effect.mapError((cause) => new MailboxStorageError({ operation: "outbox.from", cause })),
        );
        const key = yield* random
          .randomBytes(32)
          .pipe(Effect.map(Base64Url.encode), Effect.flatMap(decodeKey), Effect.orDie);
        const id = MailId.make(messageId);
        const titled = yield* withTheirTitles(said);
        const envelope = {
          v: 1 as const,
          id,
          sentAt: yield* nowIso,
          draft: titled,
          files,
          from,
          ...(schedule && { series: schedule.series }),
        };
        return store
          .addMail({
            ...(schedule && { schedule }),
            caller,
            mailbox: { environmentId: mailbox, name },
            envelope,
            key,
            paths,
            request,
          })
          .pipe(Effect.as(id));
      }),
    });
    return yield* sentMail(caller, mailId).pipe(
      store.read("outbox.sent"),
      Effect.catchTags({
        MailNotFoundError: (cause) =>
          Effect.fail(new MailboxStorageError({ operation: "outbox.sent", cause })),
      }),
    );
  }, Effect.provide(services));

  const send: MailOutbox["Service"]["send"] = Effect.fn("MailOutbox.send")(function* ({
    caller,
    draft,
    clientRequestId,
  }) {
    const content = { mail: yield* encodeDraft(draft).pipe(refusedDraft) };
    return yield* sendAs({ caller, draft, clientRequestId, content });
  });

  const mayGoOn = Effect.fn("MailOutbox.mayGoOn")(function* (
    caller: MailCaller,
    mailId: MailId,
    questions: Pick<MailSaidDraft, "questions" | "combined">,
  ) {
    const { closing } = yield* own(caller, mailId);
    if (closing?.outcome === "withdrawn" || closing?.outcome === "returned") {
      return yield* new MailAlreadyClosedError({ mailId, outcome: closing.outcome });
    }
    const earlier = (yield* store.said(mailId)).flatMap((each) =>
      each.by === "agent" && OutboxStore.inConversation(each) ? [each.message] : [],
    );
    const problem = mailWriteBackProblem(earlier, questions);
    if (problem !== null) return yield* new MailDraftRefusedError({ problem });
  });

  const reply: MailOutbox["Service"]["reply"] = Effect.fn("MailOutbox.reply")(function* ({
    caller,
    mailId,
    said: draft,
    waitForMailbox,
    clientRequestId,
  }) {
    yield* own(caller, mailId).pipe(store.read("outbox.reply"));
    const content = { mailId, said: yield* encodeSaid(draft).pipe(refusedDraft) };
    const { messageId } = yield* once({
      caller,
      clientRequestId,
      content,
      write: Effect.fnUntraced(function* (messageId, request) {
        yield* mayGoOn(caller, mailId, draft).pipe(store.read("outbox.reply"));
        const { said, files, paths } = yield* packDraft(messageId, draft);
        const message = {
          ...said,
          id: messageId,
          at: yield* nowIso,
          by: "agent" as const,
          files,
        };
        return mayGoOn(caller, mailId, draft).pipe(
          Effect.andThen(store.addReply({ caller, mailId, message, paths, request })),
          Effect.as(mailId),
        );
      }),
    });
    if (!waitForMailbox) return yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
    const result = Effect.gen(function* () {
      const { sent, all } = yield* shown(yield* own(caller, mailId), yield* nowIso);
      const item = all.find((each) => each.id === messageId);
      if (item?.by !== "agent") return yield* new MailNotFoundError({ mailId });
      return { ...sent, status: replyStatus(item, store.stuckReason(sent.mailbox)) };
    }).pipe(store.read("outbox.replyStatus"));
    return yield* Effect.gen(function* () {
      const changes = yield* store.changes;
      while (true) {
        const sent = yield* result;
        if (sent.status.state !== "queued" || sent.status.stuck !== null) return sent;
        yield* PubSub.take(changes);
      }
    }).pipe(Effect.scoped, Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => result }));
  }, Effect.provide(services));

  const list: MailOutbox["Service"]["list"] = Effect.fn("MailOutbox.list")(function* ({ caller }) {
    const now = yield* nowIso;
    return yield* store.mailsOf(caller).pipe(
      Effect.flatMap(Effect.forEach((mail) => shown(mail, now))),
      Effect.map((mails) => mails.map(({ sent }) => sent)),
      store.read("outbox.list"),
    );
  });

  const read: MailOutbox["Service"]["read"] = Effect.fn("MailOutbox.read")(function* ({
    caller,
    mailId,
  }) {
    const now = yield* nowIso;
    const { mail, sent, said } = yield* own(caller, mailId).pipe(
      Effect.flatMap((mail) => Effect.map(shown(mail, now), (view) => ({ mail, ...view }))),
      store.read("outbox.read"),
    );
    const maxUserSeq = said.reduce(
      (max, each) => (each.by === "user" ? Math.max(max, each.message.seq) : max),
      0,
    );
    if (maxUserSeq > mail.readSeq) {
      yield* store.markRead(mailId, maxUserSeq).pipe(store.keep("outbox.markRead"));
    }
    return { ...sent, messages: said.map(messageOf) };
  });

  const withdrawAs = Effect.fn("MailOutbox.withdrawAs")(function* (
    caller: OutboxCaller,
    mailId: MailId,
    why: Pick<MailWithdrawRequest, "reason">,
    onlyIfNotDue = false,
  ) {
    const atMailbox = Effect.fnUntraced(function* (
      mail: OutboxStore.OutgoingMail,
      waitingReplyId?: MailMessageId,
    ) {
      const { mailbox, key, deliveredAt } = mail;
      return yield* carriers
        .to(mailbox)
        .withdraw({
          mailId,
          key,
          ...why,
          ...(onlyIfNotDue && { onlyIfNotDue: true as const }),
          ...(waitingReplyId === undefined ? {} : { waitingReplyId }),
        })
        .pipe(
          Effect.catchTags({
            MailRefusedError: ({ refused }) =>
              refused === "mail_not_found" && deliveredAt === null
                ? Effect.succeed({ outcome: "withdrawn" as const })
                : Effect.fail(new MailboxUnreachableError({ environmentId: mailbox })),
            MailboxAwayError: (cause) =>
              Effect.fail(new MailboxUnreachableError({ environmentId: mailbox, cause })),
          }),
        );
    });
    return yield* Effect.gen(function* () {
      const { mail, said } = yield* Effect.all({
        mail: own(caller, mailId),
        said: store.said(mailId),
      }).pipe(store.read("outbox.withdraw"));
      const last = OutboxStore.lastAgentMessage(said);
      const waiting = OutboxStore.waitingReplyOf(said);
      const waitingId = waiting?.id ?? (last?.disposition === "cancelled" ? last.id : undefined);
      if (mail.closing?.outcome === "withdrawn") return;
      if (
        mail.closing !== null &&
        (waitingId === undefined || mail.closing.outcome === "returned")
      ) {
        return yield* new MailAlreadyClosedError({ mailId, outcome: mail.closing.outcome });
      }
      const startedAt = yield* nowIso;
      if (
        onlyIfNotDue &&
        (!mail.envelope.draft.deliverAt || mail.envelope.draft.deliverAt <= startedAt)
      )
        return;
      const { outcome, cancelledReplyId, postedReply }: MailWithdrawResponse =
        mail.attemptedAt === null ? { outcome: "withdrawn" } : yield* atMailbox(mail, waitingId);
      if (outcome === "already_due") return;
      if (postedReply && waitingId) {
        yield* store
          .delivered(waitingId, { ...postedReply, files: [] }, yield* nowIso)
          .pipe(store.change("outbox.posted"));
      }
      const cancelled =
        cancelledReplyId ?? (!postedReply && waiting?.atMailbox === false ? waiting.id : undefined);
      if (outcome !== "withdrawn" && cancelled === undefined) {
        return yield* new MailAlreadyClosedError({ mailId, outcome });
      }
      yield* Effect.gen(function* () {
        const now = yield* nowIso;
        yield* store.cancelWaiting(mailId, now, cancelled);
        if (outcome === "withdrawn") {
          yield* store.close(mailId, { outcome, closedAt: onlyIfNotDue ? startedAt : now, ...why });
        }
      }).pipe(store.change("outbox.withdraw"));
      if (mail.deliveredAt === null) yield* files.drop(MailMessageId.make(mailId));
      if (cancelled !== undefined) yield* files.drop(cancelled);
      return cancelled;
    }).pipe((withdrawing) => store.alone(mailId, withdrawing));
  });

  const withdraw: MailOutbox["Service"]["withdraw"] = Effect.fn("MailOutbox.withdraw")(function* ({
    caller,
    mailId,
    reason,
  }) {
    const why =
      reason === undefined
        ? {}
        : { reason: yield* decodeReason(reason.replace(/\s+/gu, " ")).pipe(refusedDraft) };
    const cancelledReplyId = yield* withdrawAs(caller, mailId, why);
    const sent = yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
    return cancelledReplyId === undefined ? sent : { ...sent, cancelledReplyId };
  });

  const closingRefusal = (closing: MailClosing) => {
    switch (closing.outcome) {
      case "withdrawn":
        return "This mail was already withdrawn.";
      case "returned":
        return "This mail was already returned by the screener.";
      case "done":
        return "The user already marked this mail Done.";
    }
  };

  const done: MailOutbox["Service"]["done"] = Effect.fn("MailOutbox.done")(function* ({
    caller,
    mailId,
  }) {
    return yield* Effect.gen(function* () {
      const { mail, said } = yield* Effect.all({
        mail: own(caller, mailId),
        said: store.said(mailId),
      }).pipe(store.read("outbox.done"));
      const refuse = (problem: string) =>
        Effect.fail(new MailDoneRefusedError({ mailId, problem }));
      if (mail.lostAt !== null) return yield* refuse("This mail is no longer in the mailbox.");
      if (mail.closing !== null) return yield* refuse(closingRefusal(mail.closing));
      if (mail.deliveredAt === null) {
        return yield* refuse(
          "This mail hasn't reached the mailbox yet; use `withdraw` to take it back.",
        );
      }
      if (OutboxStore.waitingReplyOf(said) !== undefined) {
        return yield* refuse(
          "This mail has a scheduled reply waiting to be delivered; use `withdraw` to cancel it.",
        );
      }
      const hasUnsentReply = said.some(
        (each) =>
          each.by === "agent" &&
          each.deliveredAt === null &&
          each.refusedAt === null &&
          each.disposition !== "cancelled",
      );
      if (hasUnsentReply) {
        return yield* refuse(
          "You have a reply waiting to be delivered in this mail; wait for it or use `withdraw`.",
        );
      }
      const userMessages = said.filter(
        (each): each is OutboxStore.ReceivedSaid => each.by === "user",
      );
      const deliveredToThread =
        mail.threadId === null
          ? 0
          : userMessages.reduce(
              (max, each) =>
                each.arrival?.reached === "thread" ? Math.max(max, each.message.seq) : max,
              0,
            );
      const after = Math.max(mail.readSeq, deliveredToThread);
      if (userMessages.some((each) => each.message.seq > after)) {
        return yield* refuse("The user wrote again since you last read this mail. Read it first.");
      }
      const carried = yield* carriers
        .to(mail.mailbox)
        .done({ mailId, key: mail.key, after })
        .pipe(
          Effect.map((response) => ({ _tag: "answered" as const, response })),
          Effect.catchTags({
            MailRefusedError: ({ refused }) =>
              Effect.succeed({ _tag: "refused" as const, refused }),
            MailboxAwayError: ({ reason }) => Effect.succeed({ _tag: "away" as const, reason }),
          }),
        );
      if (carried._tag === "refused") {
        if (carried.refused === "mail_not_found") {
          yield* store
            .lost(mail.mailbox, [mailId], yield* nowIso)
            .pipe(store.change("outbox.lost"));
          return yield* refuse("This mail is no longer in the mailbox.");
        }
        return yield* refuse("The mailbox refused to close this mail.");
      }
      if (carried._tag === "away") {
        if (carried.reason === "mailbox_too_old") {
          const where =
            mail.mailbox === carriers.here
              ? "This machine's mailbox"
              : `The mailbox on ${mail.mailboxName}`;
          return yield* refuse(
            `${where} needs a newer T3 Code before you can close a mail with \`done\`.`,
          );
        }
        if (mail.agentDone?.state === "done" && mail.agentDone.after >= after) {
          return yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
        }
        const conversation = said.filter(OutboxStore.inConversation);
        const latest = conversation.at(-1);
        if (latest === undefined || latest.by === "agent") {
          return yield* refuse(
            "Your message or question in this mail is still unanswered; use `withdraw` to take it back.",
          );
        }
        if (latest.message.kind?.is !== "chat" || latest.message.bundle !== undefined) {
          return yield* refuse("This mail is already answered.");
        }
        yield* store
          .queueAgentDone(mailId, after, yield* nowIso)
          .pipe(store.change("outbox.queueDone"));
        yield* store.reached(mail.mailbox, carried.reason);
        return yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
      }
      if (carried.response.outcome === "refused") {
        if (mail.agentDone?.state === "pending") {
          yield* store.clearAgentDone(mailId).pipe(store.change("outbox.clearDone"));
        }
        return yield* refuse(carried.response.message);
      }
      yield* store
        .finishAgentDone(mailId, after, carried.response.closedAt)
        .pipe(store.change("outbox.done"));
      return yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
    }).pipe((closing) => store.alone(mailId, closing));
  });

  const callerOf = ({ threadId }: MailFromT3Ref) => ({ origin: "t3", threadId }) as const;

  const threadless = { origin: "t3", threadId: null } as const;
  const schedules = yield* KeyedLock.make<string>();
  const replace = Effect.fn("MailFromT3.replace")(function* (
    slot: OutboxStore.DailySchedule,
    draft: (MailDraft & { readonly deliverAt: IsoDateTime }) | null,
  ) {
    const now = yield* nowIso;
    if (draft && draft.deliverAt <= now) return;
    const previous = yield* store.scheduled(slot).pipe(store.read("outbox.schedule"));
    if (draft) yield* encodeDraft(draft).pipe(refusedDraft);
    if (previous) {
      const { deliverAt } = previous.envelope.draft;
      if (
        previous.closing ||
        !deliverAt ||
        deliverAt <= now ||
        Equal.equals(previous.envelope.draft, draft)
      )
        return;
      yield* withdrawAs(threadless, previous.id, {}, true).pipe(
        Effect.catchTags({
          MailAlreadyClosedError: () => Effect.void,
          MailNotFoundError: () => Effect.void,
        }),
      );
      if (yield* store.scheduled(slot).pipe(store.read("outbox.schedule"))) return;
    }
    if (!draft) return;
    yield* sendAs({
      caller: threadless,
      draft,
      schedule: slot,
      clientRequestId: yield* random.uuidV4(),
      content: SENT_ONCE,
    }).pipe(Effect.catchTags({ MailRequestReusedError: Effect.die }));
  });

  yield* forkParked(
    keepDelivering({
      changes: store.changes,
      waiting: nowIso.pipe(Effect.flatMap(store.superseded), store.read("outbox.superseded")),
      deliverAll: (id) =>
        withdrawAs(threadless, id, {}).pipe(
          Effect.as("all_arrived" as const),
          Effect.catchTags({
            MailAlreadyClosedError: () => Effect.succeed("held" as const),
            MailNotFoundError: () => Effect.succeed("all_arrived" as const),
          }),
        ),
      undelivered: "Couldn't take back an earlier reminder.",
    }),
  );

  const fromT3 = MailFromT3.of({
    schedule: Effect.fn("MailFromT3.schedule")((slot, draft) =>
      schedules.withLock(slot.series, replace(slot, draft)),
    ),
    send: Effect.fn("MailFromT3.send")(function* ({ draft, ...ref }) {
      yield* encodeDraft(draft).pipe(refusedDraft);
      return yield* sendAs({
        caller: callerOf(ref),
        draft,
        clientRequestId: ref.key,
        content: SENT_ONCE,
      }).pipe(Effect.catchTags({ MailRequestReusedError: Effect.die }));
    }),
    withdraw: Effect.fn("MailFromT3.withdraw")(function* (ref) {
      const caller = callerOf(ref);
      const sent = yield* store.requestOf(caller, ref.key).pipe(store.read("outbox.fromT3"));
      if (sent === null) return;
      yield* withdrawAs(caller, sent.mailId, {}).pipe(
        Effect.catchTags({
          MailAlreadyClosedError: () => Effect.void,
          MailNotFoundError: () => Effect.void,
        }),
      );
    }),
    open: store.openFromT3.pipe(store.read("outbox.openFromT3")),
  });

  return Context.make(MailOutbox, MailOutbox.of({ send, reply, list, read, withdraw, done })).pipe(
    Context.add(MailFromT3, fromT3),
  );
});

export const layer = Layer.effectContext(make);
