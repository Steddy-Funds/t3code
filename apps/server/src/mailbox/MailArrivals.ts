import {
  type IsoDateTime,
  type MailAgentMessage,
  MailAlreadyClosedError,
  type MailAnswersRequest,
  type MailAnswersResponse,
  type MailArrival,
  type MailboxStorageError,
  type MailDeliverRequest,
  type MailDeliverResponse,
  type MailEscalateRequest,
  type MailEscalateResponse,
  type MailFileHash,
  type MailFileProgress,
  type MailId,
  type MailKey,
  MailMessageId,
  MailMessageIdReusedError,
  MailNotFoundError,
  type MailOrigin,
  type MailOutcome,
  MailReplyRefusedError,
  type MailWithdrawRequest,
  mailWriteBackProblem,
  type MailWriteBackRequest,
  type MailWriteBackResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Stream from "effect/Stream";

import type { StoredMailFile } from "./Mailbox.ts";
import * as MailFiles from "./MailFiles.ts";
import { withoutFalseIcon } from "./mailIcon.ts";
import { mailKeyHashOf, sameMailKey } from "./mailKey.ts";
import {
  agentMessagesOf,
  type MailRecord,
  nextSeq,
  standsStill,
  userSaidWith,
} from "./mailRecord.ts";
import { afterAgentMessage, isUsersTurn } from "./mailStanding.ts";
import * as MailStore from "./MailStore.ts";

type Refused = MailNotFoundError | MailboxStorageError;

export class MailArrivals extends Context.Service<
  MailArrivals,
  {
    readonly deliver: (
      input: MailDeliverRequest & { readonly arrivedOver: MailOrigin["arrivedOver"] },
    ) => Effect.Effect<
      MailDeliverResponse,
      MailMessageIdReusedError | MailReplyRefusedError | Refused
    >;
    readonly writeBack: (
      input: MailWriteBackRequest,
    ) => Effect.Effect<
      MailWriteBackResponse,
      MailMessageIdReusedError | MailAlreadyClosedError | MailReplyRefusedError | Refused
    >;
    readonly answers: (
      input: MailAnswersRequest,
    ) => Effect.Effect<MailAnswersResponse, MailboxStorageError>;
    readonly withdraw: (input: MailWithdrawRequest) => Effect.Effect<MailOutcome, Refused>;
    readonly escalate: (
      input: MailEscalateRequest,
    ) => Effect.Effect<MailEscalateResponse, MailAlreadyClosedError | Refused>;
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

const make = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
  const files = yield* MailFiles.MailFiles;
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
    envelope: sent,
    key,
    arrivedOver,
  }) {
    const envelope = { ...sent, from: withoutFalseIcon(sent.from) };
    const { id: mailId, from, draft } = envelope;
    const rootThread =
      envelope.rootThread ??
      (from.origin === "internal" && from.thread !== undefined
        ? { environmentId: from.environmentId, ...from.thread }
        : null);
    if (draft.scope === "thread" && rootThread === null) {
      return yield* new MailReplyRefusedError({
        mailId,
        problem: "Thread mailbox scope requires a root thread.",
      });
    }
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
      const existing = yield* loadWithKey(mailId, keyHash, now);
      if (
        existing.standing.state !== "held" &&
        existing.standing.state !== "closed" &&
        existing.scope === "thread" &&
        (draft.scope ?? "global") === "global" &&
        envelope.escalation !== undefined
      ) {
        const escalation = envelope.escalation;
        const nextQueuedAt = existing.standing.state === "open" ? now : existing.queuedAt;
        yield* store.update(
          existing,
          {
            scope: "global",
            escalation,
            opened: false,
            ...(nextQueuedAt === null ? {} : { queuedAt: nextQueuedAt }),
          },
          now,
        );
        yield* store.event(mailId, "escalated", now);
      }
    }).pipe(store.change("mailbox.deliver"));
    return { files: yield* files.progressOf(mailId, envelope.files) };
  });

  const writeBack: MailArrivals["Service"]["writeBack"] = Effect.fn("MailArrivals.writeBack")(
    function* ({ mailId, key, message, files: attached }) {
      const keyHash = yield* hashOf(key);
      const now = yield* nowIso;
      const seq = yield* Effect.gen(function* () {
        const record = yield* loadWithKey(mailId, keyHash, now);
        const asSaid = (seq: number): MailAgentMessage => ({
          ...message,
          seq,
          by: "agent",
          files: attached,
        });
        const known = agentMessagesOf(record).find(({ id }) => id === message.id);
        if (known !== undefined && Equal.equals(known, asSaid(known.seq))) return known.seq;
        if ((yield* store.mailOfMessage(message.id)) !== null) {
          return yield* new MailMessageIdReusedError({ mailId, messageId: message.id });
        }
        const { standing } = record;
        const next = afterAgentMessage(standing);
        if (next.state === "closed") {
          return yield* new MailAlreadyClosedError({ mailId, outcome: next.outcome });
        }
        const said = asSaid(nextSeq(record));
        const problem = mailWriteBackProblem(agentMessagesOf(record), said);
        if (problem !== null) return yield* new MailReplyRefusedError({ mailId, problem });
        const grown = yield* store.addAgentMessage(record, said);
        yield* store.update(
          grown,
          {
            standing: next,
            opened: false,
            ...(isUsersTurn(standing) || standing.state === "not_due" ? {} : { queuedAt: now }),
          },
          now,
        );
        yield* store.event(mailId, "written_back", now, { messageId: message.id });
        return said.seq;
      }).pipe(store.change("mailbox.writeBack"));
      return { seq, files: yield* files.progressOf(mailId, attached) };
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
    const comesBack =
      isThreadGone(arrival) &&
      !record.said.some((each) => each.by === "user" && isThreadGone(each.arrival)) &&
      (standing.state === "held" || standing.state === "closed") &&
      standing.outcome === "answered";
    yield* store.update(
      recorded,
      comesBack ? { standing: { state: "open" }, queuedAt: now, opened: false } : {},
      now,
    );
    yield* store.event(mailId, "delivered", now, { messageId });
  });

  const handOut = Effect.fn("MailArrivals.handOut")(function* (
    asks: ReadonlyArray<MailStore.MailAsk>,
  ) {
    const now = yield* nowIso;
    return yield* Effect.gen(function* () {
      const news = yield* store.answers(asks, now);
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
    waitSeconds,
  }) {
    const hashed = yield* Effect.forEach(asks, ({ key, ...ask }) =>
      Effect.map(hashOf(key), (keyHash) => ({ ...ask, keyHash })),
    );
    const reported = yield* Effect.forEach(arrivals, ({ key, ...arrived }) =>
      Effect.map(hashOf(key), (keyHash) => ({ ...arrived, key, keyHash })),
    );
    if (reported.length > 0) {
      const now = yield* nowIso;
      yield* Effect.forEach(
        reported,
        (arrived) =>
          takeArrival(arrived, arrived.keyHash, now).pipe(
            Effect.catchTags({ MailNotFoundError: () => Effect.void }),
          ),
        { discard: true },
      ).pipe(store.change("mailbox.arrivals"));
    }
    const waitUntil = DateTime.addDuration(yield* DateTime.now, Duration.seconds(waitSeconds));
    const subscription = yield* store.changes;
    while (true) {
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const { news, next } = yield* Effect.all({
        news: store.answers(hashed, at),
        next: store.nextDelivery(at),
      }).pipe(store.read("mailbox.answers"));
      if (news.mails.length > 0) return yield* handOut(hashed);
      const left = DateTime.toEpochMillis(waitUntil) - DateTime.toEpochMillis(now);
      if (news.notFound.length > 0 || left <= 0) return news;
      const untilNext = next === null ? left : Date.parse(next) - DateTime.toEpochMillis(now);
      yield* Effect.raceFirst(
        PubSub.take(subscription),
        Effect.sleep(Duration.millis(Math.min(left, untilNext))),
      );
    }
  }, Effect.scoped);

  const withdraw: MailArrivals["Service"]["withdraw"] = Effect.fn("MailArrivals.withdraw")(
    function* ({ mailId, key }) {
      const keyHash = yield* hashOf(key);
      const now = yield* nowIso;
      return yield* Effect.gen(function* () {
        const record = yield* loadWithKey(mailId, keyHash, now);
        const { standing } = record;
        if (standing.state === "held" || standing.state === "closed") return standing.outcome;
        yield* store.update(
          record,
          { standing: { state: "closed", outcome: "withdrawn", closedAt: now } },
          now,
        );
        yield* store.event(mailId, "withdrawn", now);
        return "withdrawn" as const;
      }).pipe(store.change("mailbox.withdraw"));
    },
  );

  const escalate: MailArrivals["Service"]["escalate"] = Effect.fn("MailArrivals.escalate")(
    function* ({ mailId, key, reason }) {
      const keyHash = yield* hashOf(key);
      const now = yield* nowIso;
      return yield* Effect.gen(function* () {
        const record = yield* loadWithKey(mailId, keyHash, now);
        const { standing } = record;
        if (standing.state === "held" || standing.state === "closed") {
          return yield* new MailAlreadyClosedError({ mailId, outcome: standing.outcome });
        }
        if (record.scope === "global") {
          return {
            scope: "global" as const,
            escalated: false,
            escalation: record.escalation,
          };
        }
        const escalation = {
          at: now,
          by: "agent" as const,
          ...(reason === undefined ? {} : { reason }),
        };
        const nextQueuedAt = standing.state === "open" ? now : record.queuedAt;
        yield* store.update(
          record,
          {
            scope: "global",
            escalation,
            opened: false,
            ...(nextQueuedAt === null ? {} : { queuedAt: nextQueuedAt }),
          },
          now,
        );
        yield* store.event(mailId, "escalated", now);
        if (standing.state === "open" && nextQueuedAt === record.queuedAt) {
          yield* store.event(mailId, "queued", now);
        }
        return {
          scope: "global" as const,
          escalated: true,
          escalation,
        };
      }).pipe(store.change("mailbox.escalate"));
    },
  );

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
    return agentMessagesOf(record)
      .flatMap((said) => said.files)
      .find((file) => file.sha256 === sha256);
  });

  const fileArrived = Effect.fn("MailArrivals.fileArrived")(function* (mailId: MailId) {
    const now = yield* nowIso;
    yield* store.load(mailId, now).pipe(
      Effect.flatMap((record) => store.update(record, {}, now)),
      store.change("mailbox.fileArrived"),
    );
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
    escalate,
    receiveFile,
    adoptFile,
    userFile,
  });
});

export const layer = Layer.effect(MailArrivals, make);
