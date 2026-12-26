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
  type MailEscalation,
  MailId,
  MailKey,
  type MailKind,
  MailMessageId,
  MailNotFoundError,
  MailSaidDraft,
  type MailScope,
  type MailStuck,
  type MailThreadRef,
  type MailUserMessage,
  mailWriteBackProblem,
  OrchestratorMcpClientRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as MailCarriers from "./MailCarriers.ts";
import type { Rows } from "./mailDatabase.ts";
import { MailDraftRefusedError, type MailFileUnreadableError, packDraft } from "./mailPacking.ts";
import {
  isThreadAncestor,
  mailSenderOf,
  resolveRootThread,
  withTheirTitles,
} from "./mailSender.ts";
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

export type MailCaller =
  | { readonly origin: "internal"; readonly threadId: ThreadId }
  | {
      readonly origin: "external";
      readonly sessionId: AuthSessionId;
      readonly client: string;
    };

export type SentMailState =
  | { readonly state: "queued"; readonly stuck: MailStuck["reason"] | null }
  | {
      readonly state: "scheduled";
      readonly deliverAt: IsoDateTime;
      readonly atMailbox: boolean;
    }
  | { readonly state: "open" }
  | { readonly state: "answered" }
  | { readonly state: "closed"; readonly closing: MailClosing };

export type SentMailMessage =
  | (Omit<MailAgentMessage, "seq"> & { readonly seq: number | null })
  | (MailUserMessage & { readonly delivery: MailDelivery });

export interface SentMail {
  readonly id: MailId;
  readonly title: string;
  readonly kind: MailKind;
  readonly scope: MailScope;
  readonly rootThread?: MailThreadRef;
  readonly escalation?: MailEscalation;
  readonly sentAt: IsoDateTime;
  readonly mailbox: EnvironmentId;
  readonly status: SentMailState;
}

export interface EscalatedMail {
  readonly mail: SentMail;
  readonly escalated: boolean;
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
    }) => Effect.Effect<
      SentMail,
      MailNotFoundError | MailAlreadyClosedError | MailboxUnreachableError | OutboxError
    >;
    readonly escalate: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
      readonly reason?: string;
    }) => Effect.Effect<
      EscalatedMail,
      MailNotFoundError | MailAlreadyClosedError | MailboxUnreachableError | OutboxError
    >;
  }
>()("t3/mailbox/MailOutbox") {}

type RequestId = typeof OrchestratorMcpClientRequestId.Type;

const refusedDraft = Effect.mapError(
  (error: Schema.SchemaError) => new MailDraftRefusedError({ problem: error.message }),
);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const encodeDraft = Schema.encodeEffect(MailDraft);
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
  return { state: said.at(-1)?.by === "user" ? "answered" : "open" };
};

const messageOf = (said: OutboxStore.OutboxSaid): SentMailMessage =>
  said.by === "agent"
    ? { ...said.message, seq: said.seq }
    : { ...said.message, delivery: said.arrival ?? { reached: "not_yet" } };

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const files = yield* OutboxFiles.OutboxFiles;
  const carriers = yield* MailCarriers.MailCarriers;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<
    | Effect.Services<ReturnType<typeof mailSenderOf>>
    | Effect.Services<ReturnType<typeof resolveRootThread>>
    | Effect.Services<ReturnType<typeof isThreadAncestor>>
    | Effect.Services<ReturnType<typeof packDraft>>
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
    const said = yield* store.said(mail.id);
    const { title, kind } = mail.envelope.draft;
    const sent: SentMail = {
      id: mail.id,
      title,
      kind,
      scope: mail.scope,
      ...(mail.rootThread === null ? {} : { rootThread: mail.rootThread }),
      ...(mail.escalation === null ? {} : { escalation: mail.escalation }),
      sentAt: mail.envelope.sentAt,
      mailbox: mail.mailbox,
      status: statusOf(mail, said, store.stuckReason(mail.mailbox), now),
    };
    return { sent, said };
  });

  const own = Effect.fn("MailOutbox.own")(function* (caller: MailCaller, mailId: MailId) {
    return (yield* store.mailOf(caller, mailId)) ?? (yield* new MailNotFoundError({ mailId }));
  });

  const ownForEscalate = Effect.fn("MailOutbox.ownForEscalate")(function* (
    caller: MailCaller,
    mailId: MailId,
  ) {
    const mail = yield* store.mail(mailId).pipe(store.read("outbox.escalate.owner"));
    if (mail === null) return yield* new MailNotFoundError({ mailId });
    if (caller.origin === "external") {
      return mail.sessionId === caller.sessionId ? mail : yield* new MailNotFoundError({ mailId });
    }
    if (mail.threadId === caller.threadId || mail.rootThread?.threadId === caller.threadId) {
      return mail;
    }
    if (mail.threadId !== null && (yield* isThreadAncestor(caller.threadId, mail.threadId))) {
      return mail;
    }
    return yield* new MailNotFoundError({ mailId });
  });

  const sentMail = Effect.fn("MailOutbox.sentMail")(function* (caller: MailCaller, mailId: MailId) {
    return (yield* shown(yield* own(caller, mailId), yield* nowIso)).sent;
  });

  const requestOf = (clientRequestId: RequestId | undefined, content: unknown) =>
    clientRequestId === undefined ? null : { id: clientRequestId, content };

  const answeredBefore = Effect.fn("MailOutbox.answeredBefore")(function* (
    caller: MailCaller,
    request: ReturnType<typeof requestOf>,
  ) {
    if (request === null) return null;
    const before = yield* store.requestOf(caller, request.id);
    if (before === null) return null;
    return Equal.equals(before.content, request.content)
      ? before.mailId
      : yield* new MailRequestReusedError({ clientRequestId: request.id });
  });

  const once = Effect.fn("MailOutbox.once")(function* <Unwritten, Refused, Needed>({
    caller,
    clientRequestId,
    content,
    write,
  }: {
    readonly caller: MailCaller;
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
        const { mailId, isWritten } = yield* Effect.gen(function* () {
          const before = yield* answeredBefore(caller, request);
          return before === null
            ? { mailId: yield* insert, isWritten: true }
            : { mailId: before, isWritten: false };
        }).pipe(store.change("outbox.write"));
        if (!isWritten) yield* files.drop(messageId);
        return mailId;
      }).pipe(Effect.onError(() => files.drop(messageId))),
    );
  });

  const send: MailOutbox["Service"]["send"] = Effect.fn("MailOutbox.send")(function* ({
    caller,
    draft,
    clientRequestId,
  }) {
    if (draft.scope === "thread" && caller.origin !== "internal") {
      return yield* new MailDraftRefusedError({
        problem: "Thread mailbox scope is only available to T3 threads.",
      });
    }
    const content = { mail: yield* encodeDraft(draft).pipe(refusedDraft) };
    const mailId = yield* once({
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
        const rootThread =
          caller.origin === "internal"
            ? yield* resolveRootThread(caller.threadId).pipe(
                Effect.mapError(
                  (cause) => new MailboxStorageError({ operation: "outbox.rootThread", cause }),
                ),
              )
            : undefined;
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
          ...(rootThread === undefined ? {} : { rootThread }),
        };
        return store
          .addMail({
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
      each.by === "agent" && each.refusedAt === null ? [each.message] : [],
    );
    const problem = mailWriteBackProblem(earlier, questions);
    if (problem !== null) return yield* new MailDraftRefusedError({ problem });
  });

  const reply: MailOutbox["Service"]["reply"] = Effect.fn("MailOutbox.reply")(function* ({
    caller,
    mailId,
    said: draft,
    clientRequestId,
  }) {
    yield* own(caller, mailId).pipe(store.read("outbox.reply"));
    const content = { mailId, said: yield* encodeSaid(draft).pipe(refusedDraft) };
    yield* once({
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
    return yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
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
    const { sent, said } = yield* own(caller, mailId).pipe(
      Effect.flatMap((mail) => shown(mail, now)),
      store.read("outbox.read"),
    );
    return { ...sent, messages: said.map(messageOf) };
  });

  const withdraw: MailOutbox["Service"]["withdraw"] = Effect.fn("MailOutbox.withdraw")(function* ({
    caller,
    mailId,
  }) {
    const closeAsWithdrawn = Effect.fnUntraced(function* () {
      const closedAt = yield* nowIso;
      yield* store
        .close(mailId, { outcome: "withdrawn", closedAt })
        .pipe(store.change("outbox.withdraw"));
    });
    const atMailbox = Effect.fnUntraced(function* (mail: OutboxStore.OutgoingMail) {
      const { mailbox, key, deliveredAt } = mail;
      return yield* carriers
        .to(mailbox)
        .withdraw({ mailId, key })
        .pipe(
          Effect.map(({ outcome }) => outcome),
          Effect.catchTags({
            MailRefusedError: ({ refused }) =>
              refused === "mail_not_found" && deliveredAt === null
                ? Effect.succeed("withdrawn" as const)
                : Effect.fail(new MailboxUnreachableError({ environmentId: mailbox })),
            MailboxAwayError: (cause) =>
              Effect.fail(new MailboxUnreachableError({ environmentId: mailbox, cause })),
          }),
        );
    });
    yield* Effect.gen(function* () {
      const mail = yield* own(caller, mailId).pipe(store.read("outbox.withdraw"));
      if (mail.closing !== null) {
        if (mail.closing.outcome === "withdrawn") return;
        return yield* new MailAlreadyClosedError({ mailId, outcome: mail.closing.outcome });
      }
      const outcome = mail.attemptedAt === null ? "withdrawn" : yield* atMailbox(mail);
      if (outcome !== "withdrawn") return yield* new MailAlreadyClosedError({ mailId, outcome });
      yield* closeAsWithdrawn();
      if (mail.deliveredAt === null) yield* files.drop(MailMessageId.make(mailId));
    }).pipe((withdrawing) => store.alone(mailId, withdrawing));
    return yield* sentMail(caller, mailId).pipe(store.read("outbox.sent"));
  });

  const escalate: MailOutbox["Service"]["escalate"] = Effect.fn("MailOutbox.escalate")(function* ({
    caller,
    mailId,
    reason,
  }) {
    const escalateLocal = Effect.fnUntraced(function* (mail: OutboxStore.OutgoingMail) {
      if (mail.scope === "global") {
        return { scope: "global" as const, escalated: false, escalation: mail.escalation };
      }
      const now = yield* nowIso;
      const escalation: MailEscalation = {
        at: now,
        by: "agent",
        ...(reason === undefined ? {} : { reason }),
      };
      const envelope = {
        ...mail.envelope,
        draft: { ...mail.envelope.draft, scope: "global" as const },
        escalation,
      };
      yield* store
        .updateScope({
          mailId,
          scope: "global",
          escalation,
          escalationDeliveredAt: null,
          envelope,
        })
        .pipe(store.change("outbox.escalate"));
      return { scope: "global" as const, escalated: true, escalation };
    });

    const atMailbox = Effect.fnUntraced(function* (mail: OutboxStore.OutgoingMail) {
      const { mailbox, key, deliveredAt } = mail;
      return yield* carriers
        .to(mailbox)
        .escalate({ mailId, key, ...(reason === undefined ? {} : { reason }) })
        .pipe(
          Effect.catchTags({
            MailRefusedError: ({ refused }) => {
              if (refused === "mail_not_found" && deliveredAt === null) {
                return escalateLocal(mail).pipe(
                  Effect.map((local) => ({ ...local, persisted: true })),
                );
              }
              if (refused === "mail_closed") {
                return Effect.fail(
                  new MailAlreadyClosedError({
                    mailId,
                    outcome: mail.closing?.outcome ?? "answered",
                  }),
                );
              }
              return Effect.fail(new MailboxUnreachableError({ environmentId: mailbox }));
            },
            MailboxAwayError: () =>
              escalateLocal(mail).pipe(Effect.map((local) => ({ ...local, persisted: true }))),
          }),
        );
    });

    const escalated = yield* Effect.gen(function* () {
      const mail = yield* ownForEscalate(caller, mailId);
      if (mail.closing !== null) {
        return yield* new MailAlreadyClosedError({ mailId, outcome: mail.closing.outcome });
      }
      if (mail.attemptedAt === null) {
        return (yield* escalateLocal(mail)).escalated;
      }
      const result = yield* atMailbox(mail);
      if (!("persisted" in result)) {
        const now = yield* nowIso;
        yield* store
          .updateScope({
            mailId,
            scope: result.scope,
            escalation: result.escalation,
            escalationDeliveredAt: result.escalation === null ? null : now,
          })
          .pipe(store.change("outbox.escalate"));
      }
      return result.escalated;
    }).pipe((escalating) => store.alone(mailId, escalating));

    const updated = yield* Effect.gen(function* () {
      const mail = yield* store.mail(mailId);
      if (mail === null) return yield* new MailNotFoundError({ mailId });
      return (yield* shown(mail, yield* nowIso)).sent;
    }).pipe(store.read("outbox.escalate.read"));
    return { mail: updated, escalated };
  }, Effect.provide(services));

  return MailOutbox.of({ send, reply, list, read, withdraw, escalate });
});

export const layer = Layer.effect(MailOutbox, make);
