import {
  type IsoDateTime,
  type MailAddFileInput,
  MailAlreadyClosedError,
  MailAttachmentNotFoundError,
  type MailboxError,
  type MailboxSnapshot,
  MailboxStorageError,
  type MailClosedInput,
  type MailClosedPage,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailDraftVerdictInput,
  type MailFile,
  type MailFileHash,
  type MailGuidelines,
  MailHasQuestionsError,
  type MailHeldResult,
  type MailId,
  type MailInput,
  MailMessageIdReusedError,
  MailMovedOnError,
  mailNeedsAttention,
  MailNotFoundError,
  MailNotYourTurnError,
  mailOpenAsks,
  type MailProjectIcon,
  type MailReplyInput,
  type MailReplyKind,
  mailReplyProblem,
  MailReplyRefusedError,
  mailReplyTakesTurn,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailSeenInput,
  type MailUndoInput,
  MailUndoNotNewestError,
  MailUndoTooLateError,
  type MailUserMessage,
  type MailWritten,
  withoutPrediction,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { fileHeaderMimeType } from "../workspace/fileHeaderMimeType.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailPush from "./MailPush.ts";
import { stripNotificationMarkdown } from "./mailPushCrypto.ts";
import {
  admitted,
  agentMessagesOf,
  agentPagesOf,
  agentPanelsOf,
  asTheUserSeesIt,
  draftWithoutClick,
  isPastUndo,
  mailDetailOf,
  type MailRecord,
  mayShareRow,
  messagesOf,
  newestAgentSeq,
  nextSeq,
  senderKindOf,
  standsStill,
  userSaidWith,
  waitingOnAgent,
} from "./mailRecord.ts";
import { afterUserReply, makeReplyKinds, sameSubmittedReply, UNDO_TIME } from "./mailReplyKinds.ts";
import * as MailScreener from "./MailScreener.ts";
import { screenerChatOf } from "./mailScreenerChat.ts";
import {
  beforeReply,
  incomingOf,
  isUsersTurn,
  type StoredStanding,
  withIncoming,
} from "./mailStanding.ts";
import * as MailStore from "./MailStore.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxStore from "./OutboxStore.ts";
import { replyForPolicyAgent, replyForSender } from "@t3tools/shared/mailReplySignedText";

const WRITER_TIME = Duration.seconds(90);
const WAKE_TIME = Duration.seconds(30);
const SCREENER_TIME = Duration.minutes(5);
const RETRY_PAUSE = Duration.seconds(5);
const LONGEST_NAP = Duration.minutes(1);
const NOTICE_TIME = Duration.hours(1);
const INTAKES_AT_ONCE = 4;
const CLOSED_PAGE = 50;
const FILE_HEADER_BYTES = 4_096;

export interface StoredMailFile {
  readonly path: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly composerPanel?: boolean;
  readonly page?: boolean;
}

export class Mailbox extends Context.Service<
  Mailbox,
  {
    readonly changes: Stream.Stream<MailboxSnapshot, MailboxError>;
    readonly get: (input: MailInput) => Effect.Effect<MailDetail, MailNotFoundError | MailboxError>;
    readonly closed: (input: MailClosedInput) => Effect.Effect<MailClosedPage, MailboxError>;
    readonly reply: (
      input: MailReplyInput,
    ) => Effect.Effect<
      MailHeldResult,
      | MailNotFoundError
      | MailMovedOnError
      | MailNotYourTurnError
      | MailMessageIdReusedError
      | MailReplyRefusedError
      | MailboxError
    >;
    readonly saveDraft: (
      input: MailSaveDraftInput,
    ) => Effect.Effect<MailSaveDraftResult, MailNotFoundError | MailboxError>;
    readonly draftVerdict: (
      input: MailDraftVerdictInput,
    ) => Effect.Effect<MailReplyKind["is"] | null>;
    readonly delay: (
      input: MailDelayInput,
    ) => Effect.Effect<void, MailNotFoundError | MailNotYourTurnError | MailboxError>;
    readonly done: (
      input: MailDoneInput,
    ) => Effect.Effect<
      MailHeldResult,
      | MailNotFoundError
      | MailAlreadyClosedError
      | MailMovedOnError
      | MailHasQuestionsError
      | MailboxError
    >;
    readonly undo: (
      input: MailUndoInput,
    ) => Effect.Effect<
      void,
      MailNotFoundError | MailUndoNotNewestError | MailUndoTooLateError | MailboxError
    >;
    readonly addFile: (
      input: MailAddFileInput,
    ) => Effect.Effect<MailFile, MailNotFoundError | MailAttachmentNotFoundError | MailboxError>;
    readonly opened: (
      input: MailSeenInput,
    ) => Effect.Effect<void, MailNotFoundError | MailboxError>;
    readonly left: (input: MailSeenInput) => Effect.Effect<void, MailNotFoundError | MailboxError>;
    readonly guidelines: Effect.Effect<MailGuidelines, MailboxError>;
    readonly file: (input: {
      readonly mailId: MailId;
      readonly sha256: MailFileHash;
    }) => Effect.Effect<StoredMailFile, MailNotFoundError | MailboxError>;
  }
>()("t3/mailbox/Mailbox") {}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const isoAfter = (at: IsoDateTime, time: Duration.Duration) =>
  DateTime.formatIso(DateTime.addDuration(DateTime.makeUnsafe(at), time));

const isScreened = (record: MailRecord) =>
  MailScreener.isScreened(record.envelope.draft, senderKindOf(record));

const openForScreener = (record: MailRecord): ReadonlyArray<MailScreener.OpenMail> => {
  const { id, envelope, origin, arrivedAt, bundle } = record;
  if (!mayShareRow(record)) return [];
  const { kind, title } = envelope.draft;
  return [
    {
      id,
      kind,
      title,
      questions: mailOpenAsks(messagesOf(record)).questions.map(withoutPrediction),
      origin,
      arrivedAt,
      ...(bundle === null ? {} : { bundle: bundle.title }),
    },
  ];
};

const toScreen = ({ id, envelope, origin, arrivedAt }: MailRecord): MailScreener.MailToScreen => {
  const { kind, title, body, risk, questions, combined, actions, documents, cards } =
    envelope.draft;
  return {
    id,
    kind,
    title,
    body,
    questions: questions.map(withoutPrediction),
    combined: (combined ?? []).map(({ label }) => label),
    actions: actions ?? [],
    documents: (documents ?? []).map((document) => document.title),
    cards: Object.values(cards ?? {}).map((card) => card.title),
    files: envelope.files.map(({ name }) => name),
    origin,
    arrivedAt,
    ...(risk === undefined ? {} : { risk }),
  };
};

const sameFile = (left: MailFile, right: MailFile) =>
  left.sha256 === right.sha256 &&
  left.name === right.name &&
  left.mimeType === right.mimeType &&
  left.bytes === right.bytes;

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const store = yield* MailStore.MailStore;
  const replyKinds = yield* makeReplyKinds;
  const files = yield* MailFiles.MailFiles;
  const outbox = yield* OutboxStore.OutboxStore;
  const writer = yield* MailWriter.MailWriter;
  const screener = yield* MailScreener.MailScreener;
  const push = yield* MailPush.MailPush;
  const settings = yield* ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const uploads =
    yield* Effect.context<Effect.Services<ReturnType<typeof deletePendingAttachment>>>();

  const shown = Effect.fn("Mailbox.shown")(function* (mailId: MailId, now: IsoDateTime) {
    const record = yield* store.load(mailId, now);
    return record.visible ? record : yield* new MailNotFoundError({ mailId });
  });

  const snapshotOf = Effect.fn("Mailbox.snapshot")(function* (sentIcons: Set<string>) {
    const now = yield* nowIso;
    const {
      mails: all,
      closedRevision,
      newIcons,
      stuck,
    } = yield* Effect.gen(function* () {
      const rows = yield* store.inQueue;
      const wanted = new Set(rows.mails.flatMap(({ iconId }) => iconId ?? []));
      const missing = [...wanted].filter((iconId) => !sentIcons.has(iconId));
      return {
        ...rows,
        newIcons: yield* store.icons(missing),
        stuck: yield* outbox.stuck,
      };
    }).pipe(store.read("mailbox.changes"));
    for (const iconId of Object.keys(newIcons)) sentIcons.add(iconId);
    const mails = all.filter(({ status }) => status.state !== "closed");
    const closedWithWaitingReply = all.filter(({ status }) => status.state === "closed");
    return {
      now,
      mails,
      ...(closedWithWaitingReply.length === 0 ? {} : { closedWithWaitingReply }),
      newIcons,
      counts: {
        open: mails.filter(mailNeedsAttention).length,
        incoming: mails.filter(({ status }) => status.state === "incoming").length,
      },
      closedRevision,
      stuck,
    } satisfies MailboxSnapshot;
  });

  const changes = Stream.unwrap(
    Effect.gen(function* () {
      const mailChanges = yield* store.changes;
      const outboxChanges = yield* outbox.changes;
      const sentIcons = new Set<string>();
      const later = Stream.merge(
        Stream.fromSubscription(mailChanges),
        Stream.fromSubscription(outboxChanges).pipe(
          Stream.mapEffect(() => outbox.stuck.pipe(outbox.read("mailbox.stuck"))),
          Stream.changesWith(Equal.equals),
        ),
      );
      return Stream.concat(
        Stream.fromEffect(snapshotOf(sentIcons)),
        later.pipe(Stream.mapEffect(() => snapshotOf(sentIcons))),
      );
    }),
  );

  const get: Mailbox["Service"]["get"] = Effect.fn("Mailbox.get")(function* ({ mailId }) {
    const now = yield* nowIso;
    const { record, draft } = yield* Effect.all({
      record: shown(mailId, now),
      draft: store.draft(mailId),
    }).pipe(store.read("mailbox.get"));
    const progress = yield* files.progressOf(
      mailId,
      agentMessagesOf(record).flatMap((said) => said.files),
    );
    const states = new Map(progress.map(({ sha256, state }) => [sha256, state]));
    const detail = mailDetailOf(record, {
      now,
      draft,
      stateOf: ({ sha256 }) => states.get(sha256) ?? "arriving",
    });
    return detail ?? (yield* new MailNotFoundError({ mailId }));
  });

  const closed: Mailbox["Service"]["closed"] = Effect.fn("Mailbox.closed")(function* ({
    cursor,
    limit = CLOSED_PAGE,
  }) {
    const page = yield* store.closedPage({ cursor, limit });
    const wanted = new Set(page.mails.flatMap(({ iconId }) => iconId ?? []));
    const icons: Readonly<Record<string, MailProjectIcon>> = yield* store.icons([...wanted]);
    return { ...page, icons };
  }, store.read("mailbox.closed"));

  const takeReply = Effect.fn("Mailbox.takeReply")(function* (
    input: MailReplyInput["mails"][number],
    {
      now,
      bundleId,
      ...sentFrom
    }: Pick<MailUserMessage, "surface" | "bundle"> & {
      readonly now: IsoDateTime;
      readonly bundleId: string | null;
    },
  ) {
    const { mailId, messageId, lastSeen, reply, kind, basedOn, signature, policySignature } = input;
    const record = yield* shown(mailId, now);
    const known = userSaidWith(record, messageId);
    if (known !== undefined && sameSubmittedReply(known, input)) {
      return { undoUntil: known.deliverAfter, afterSend: Effect.void };
    }
    if (known !== undefined || (yield* store.mailOfMessage(messageId)) !== null) {
      return yield* new MailMessageIdReusedError({ mailId, messageId });
    }
    const goesToSeveral = sentFrom.bundle !== undefined;
    if (goesToSeveral && (bundleId === null || record.bundle?.id !== bundleId)) {
      return yield* new MailReplyRefusedError({
        mailId,
        problem: "one reply goes to several mails only when they are in one bundle",
      });
    }
    if (goesToSeveral && !mayShareRow(record)) {
      return yield* new MailReplyRefusedError({
        mailId,
        problem: "a money mail, one of T3's own or a mail waiting on its agent is answered alone",
      });
    }
    const newest = newestAgentSeq(record);
    if (lastSeen < newest) return yield* new MailMovedOnError({ mailId, newest });
    if (goesToSeveral && record.standing.state !== "open") {
      return yield* new MailReplyRefusedError({
        mailId,
        problem: "one reply goes to several mails only while each of them is open",
      });
    }
    const policyQuestionId = record.policyQuestion?.question.id ?? null;
    const forSender = replyForSender(reply, policyQuestionId);
    const takesTurn = forSender !== null && mailReplyTakesTurn(forSender);
    if (takesTurn && !isUsersTurn(record.standing)) {
      return yield* new MailNotYourTurnError({ mailId });
    }
    const problem = mailReplyProblem(messagesOf(asTheUserSeesIt(record)), reply);
    if (problem !== null) return yield* new MailReplyRefusedError({ mailId, problem });
    if (reply.files.length > 0) {
      const uploaded = yield* store.uploadedFiles(mailId);
      const unknown = reply.files.find((file) => !uploaded.some((known) => sameFile(known, file)));
      if (unknown !== undefined) {
        return yield* new MailReplyRefusedError({
          mailId,
          problem: `the file "${unknown.name}" wasn't added to this mail`,
        });
      }
    }
    const undoUntil = isoAfter(now, UNDO_TIME);
    const message: MailUserMessage = {
      id: messageId,
      seq: nextSeq(record),
      at: now,
      by: "user",
      lastSeen,
      ...sentFrom,
      ...(signature === undefined ? {} : { signature }),
      ...(policySignature === undefined ? {} : { policySignature }),
      reply,
      ...(kind === undefined ? {} : { kind }),
    };
    const said = yield* store.addUserMessage(record, message, undoUntil);
    if (policyQuestionId !== null && replyForPolicyAgent(reply, policyQuestionId) !== null) {
      yield* store.holdForPolicyAgent(mailId, messageId, undoUntil);
    }
    yield* store.update(said, afterUserReply(record, message, undoUntil, forSender), now);
    const afterSend = yield* replyKinds.forSend(record, message);
    const currentDraft = basedOn === undefined ? undefined : yield* store.draft(mailId);
    const sentDraft = draftWithoutClick(reply, now);
    if (
      basedOn === undefined ||
      (currentDraft !== null &&
        currentDraft !== undefined &&
        (currentDraft.savedAt === basedOn ||
          (sentDraft !== null && Equal.equals(currentDraft.reply, sentDraft.reply))))
    ) {
      yield* store.putDraft(mailId, null);
    }
    yield* store.event(mailId, "replied", now, { surface: sentFrom.surface, messageId });
    return { undoUntil, afterSend };
  });

  const reply: Mailbox["Service"]["reply"] = Effect.fn("Mailbox.reply")(
    function* ({ mails, surface }) {
      const now = yield* nowIso;
      const { bundle } = yield* shown(mails[0].mailId, now);
      const held = yield* Effect.forEach(mails, (send, index) =>
        takeReply(send, {
          now,
          bundleId: bundle?.id ?? null,
          surface,
          ...(mails.length > 1 ? { bundle: { mails: mails.length, row: index + 1 } } : {}),
        }),
      );
      return {
        now,
        undoUntil: held
          .map(({ undoUntil }) => undoUntil)
          .reduce((latest, until) => (until > latest ? until : latest)),
        afterSend: held.map(({ afterSend }) => afterSend),
      };
    },
    store.change("mailbox.reply"),
    Effect.flatMap(({ afterSend, ...result }) =>
      Effect.all(afterSend, { discard: true }).pipe(Effect.as(result)),
    ),
  );

  const saveDraft: Mailbox["Service"]["saveDraft"] = Effect.fn("Mailbox.saveDraft")(
    function* ({ mailId, newest, reply, basedOn, predictKind }) {
      const now = yield* nowIso;
      const record = yield* shown(mailId, now);
      const current = yield* store.draft(mailId);
      if (messagesOf(record).some(({ by, seq }) => by === "user" && seq > newest)) {
        return Effect.succeed<MailSaveDraftResult>({
          outcome: "already_sent",
          draft: current,
        });
      }
      if (basedOn !== undefined && current !== null && current.savedAt !== basedOn) {
        return Effect.succeed<MailSaveDraftResult>({
          outcome: "newer_draft",
          draft: current,
        });
      }
      const draft = draftWithoutClick(reply, now);
      yield* store.putDraft(mailId, draft);
      return replyKinds.forDraft(record, draft, predictKind === true);
    },
    store.keep("mailbox.saveDraft"),
    Effect.flatten,
  );

  const delayOne = Effect.fn("Mailbox.delayOne")(function* (
    mailId: MailId,
    until: IsoDateTime | null,
    now: IsoDateTime,
    waitingReplyId: MailDelayInput["waitingReplyId"],
  ) {
    const record = yield* shown(mailId, now);
    if (waitingReplyId !== undefined && until === null) {
      if (record.waitingReply?.id === waitingReplyId) {
        yield* store.postReply(record, record.waitingReply, now, { announces: false });
      }
      return;
    }
    const { standing } = record;
    if (!isUsersTurn(standing)) return yield* new MailNotYourTurnError({ mailId });
    if (until !== null) {
      yield* store.update(record, { standing: { state: "delayed", until } }, now);
      yield* store.event(mailId, "delayed", now);
    } else if (standing.state === "delayed") {
      const queuedAt = record.queuedAt ?? now;
      const back = { standing: { state: "open" }, queuedAt } as const;
      yield* store.update(record, back, now, { announces: false });
      yield* store.event(mailId, "undone", now);
    }
  });

  const delay: Mailbox["Service"]["delay"] = Effect.fn("Mailbox.delay")(function* ({
    mailIds,
    until,
    waitingReplyId,
  }) {
    const now = yield* nowIso;
    const ahead = until !== null && until > now ? until : null;
    yield* Effect.forEach(
      new Set(mailIds),
      (mailId) => delayOne(mailId, ahead, now, waitingReplyId),
      {
        discard: true,
      },
    );
  }, store.change("mailbox.delay"));

  const done: Mailbox["Service"]["done"] = Effect.fn("Mailbox.done")(function* ({
    mails,
    surface,
  }) {
    const now = yield* nowIso;
    const undoUntil = isoAfter(now, UNDO_TIME);
    yield* Effect.forEach(
      mails,
      ({ mailId, lastSeen }) =>
        Effect.gen(function* () {
          const record = yield* shown(mailId, now);
          const { standing } = record;
          const newest = newestAgentSeq(record);
          if (lastSeen < newest) return yield* new MailMovedOnError({ mailId, newest });
          if (standing.state === "held" || standing.state === "closed") {
            return yield* new MailAlreadyClosedError({ mailId, outcome: standing.outcome });
          }
          if (mailOpenAsks(messagesOf(asTheUserSeesIt(record))).questions.length > 0) {
            return yield* new MailHasQuestionsError({ mailId });
          }
          const held: StoredStanding = {
            state: "held",
            outcome: "done",
            by: null,
            since: now,
            surface,
            undoUntil,
            before: standing,
          };
          yield* store.update(record, { standing: held }, now);
          yield* store.event(mailId, "done", now, { surface });
        }),
      { discard: true },
    );
    return { now, undoUntil };
  }, store.change("mailbox.done"));

  const undoDone = Effect.fn("Mailbox.undoDone")(function* (record: MailRecord, now: IsoDateTime) {
    const { id: mailId, standing } = record;
    if (standing.state === "open" && standing.undoDelay?.by === null) {
      const { until } = standing.undoDelay;
      yield* store.update(record, { standing: { state: "delayed", until } }, now);
      return yield* store.event(mailId, "undone", now);
    }
    const doneUnder = (each: StoredStanding): boolean =>
      each.state === "held"
        ? each.outcome === "done" || doneUnder(each.before)
        : each.state === "closed" && each.outcome === "done";
    if (!doneUnder(standing)) return;
    if (standing.state !== "held") return yield* new MailUndoTooLateError({ mailId });
    if (standing.outcome !== "done") return yield* new MailUndoNotNewestError({ mailId });
    yield* store.update(record, { standing: standing.before }, now);
    yield* store.event(mailId, "undone", now);
  });

  const undoMessage = Effect.fn("Mailbox.undoMessage")(function* (
    record: MailRecord,
    messageId: MailUserMessage["id"],
    now: IsoDateTime,
  ) {
    const { id: mailId, standing } = record;
    const said = userSaidWith(record, messageId);
    if (said === undefined) return yield* new MailNotFoundError({ mailId });
    if (said.undoneAt !== null) return;
    if (isPastUndo(said, now)) return yield* new MailUndoTooLateError({ mailId });
    const isNewest = record.said.every(
      (each) => each.by === "agent" || !standsStill(each) || each.message.seq <= said.message.seq,
    );
    const doneSince = standing.state === "held" && standing.outcome === "done";
    if (!isNewest || doneSince) return yield* new MailUndoNotNewestError({ mailId });
    const undone = yield* store.markUndone(record, messageId, now);
    const before = beforeReply(standing, messageId, now);
    yield* store.update(undone, { standing: before }, now);
    if ((yield* store.draft(mailId)) === null) {
      yield* store.putDraft(mailId, draftWithoutClick(said.message.reply, now));
    }
    yield* store.event(mailId, "undone", now, { messageId });
  });

  const undo: Mailbox["Service"]["undo"] = Effect.fn("Mailbox.undo")(
    function* ({ mails }) {
      const now = yield* nowIso;
      yield* Effect.forEach(
        mails,
        ({ mailId, messageId }) =>
          Effect.flatMap(shown(mailId, now), (record) =>
            messageId === null ? undoDone(record, now) : undoMessage(record, messageId, now),
          ),
        { discard: true },
      );
    },
    store.change("mailbox.undo"),
    (effect, { mails }) =>
      effect.pipe(
        Effect.tap(() =>
          Effect.forEach(
            mails,
            ({ messageId }) => (messageId === null ? Effect.void : replyKinds.undo(messageId)),
            { discard: true },
          ),
        ),
      ),
  );

  const headerOf = Effect.fn("Mailbox.headerOf")(function* (path: string) {
    const chunks = yield* fileSystem
      .stream(path, { bytesToRead: FILE_HEADER_BYTES })
      .pipe(Stream.runCollect);
    return new Uint8Array(chunks.flatMap((chunk) => [...chunk]));
  });

  const addFile: Mailbox["Service"]["addFile"] = Effect.fn("Mailbox.addFile")(function* ({
    mailId,
    attachmentId,
    name,
  }: MailAddFileInput) {
    const now = yield* nowIso;
    const added = store.uploadedFile(mailId, attachmentId);
    const before = yield* Effect.andThen(shown(mailId, now), added).pipe(
      store.read("mailbox.addFile"),
    );
    if (before !== null) return before;
    const path =
      parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ? resolveAttachmentPathById({ attachmentsDir, attachmentId })
        : null;
    if (path === null) return yield* new MailAttachmentNotFoundError({ attachmentId });
    const kept = yield* files.keepCopyOf(path);
    const header = yield* headerOf(files.pathOf(kept.sha256)).pipe(
      Effect.mapError((cause) => new MailboxStorageError({ operation: "mailbox.addFile", cause })),
    );
    const file: MailFile = {
      ...kept,
      name,
      mimeType: fileHeaderMimeType(header) ?? "application/octet-stream",
    };
    const stored = yield* Effect.gen(function* () {
      const meanwhile = yield* added;
      if (meanwhile !== null) return meanwhile;
      yield* store.putUploadedFile({ mailId, attachmentId, file, now });
      return file;
    }).pipe(store.keep("mailbox.addFile"));
    yield* deletePendingAttachment(attachmentId).pipe(Effect.provide(uploads));
    return stored;
  });

  const opened: Mailbox["Service"]["opened"] = Effect.fn("Mailbox.opened")(function* ({
    mailId,
    surface,
  }) {
    const now = yield* nowIso;
    const record = yield* shown(mailId, now);
    if (!record.opened) yield* store.update(record, { opened: true }, now);
    yield* store.event(mailId, "opened", now, { surface });
  }, store.change("mailbox.opened"));

  const left: Mailbox["Service"]["left"] = Effect.fn("Mailbox.left")(function* ({
    mailId,
    surface,
  }) {
    const now = yield* nowIso;
    yield* shown(mailId, now);
    yield* store.event(mailId, "left", now, { surface });
  }, store.keep("mailbox.left"));

  const guidelines = Effect.gen(function* () {
    const { mailbox } = yield* settings.getSettings;
    const path = mailbox.spendGuidelinesPath;
    if (path === null) return { text: null };
    const text = yield* fileSystem.readFileString(expandHomePath(path, home)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    return { text };
  }).pipe(
    Effect.mapError((cause) => new MailboxStorageError({ operation: "mailbox.guidelines", cause })),
    Effect.withSpan("Mailbox.guidelines"),
  );

  const file: Mailbox["Service"]["file"] = Effect.fn("Mailbox.file")(function* ({
    mailId,
    sha256,
  }) {
    const now = yield* nowIso;
    const { named, panelHashes, pageHashes } = yield* Effect.gen(function* () {
      const record = yield* shown(mailId, now);
      const panelHashes = new Set(
        agentMessagesOf(record).flatMap((message) =>
          agentPanelsOf(message).map((entry) => entry.sha256),
        ),
      );
      const pageHashes = new Set(
        agentMessagesOf(record).flatMap((message) =>
          agentPagesOf(message).map((entry) => entry.sha256),
        ),
      );
      const said = record.said.flatMap((each) =>
        each.by === "agent" ? each.message.files : each.message.reply.files,
      );
      return {
        named: [...said, ...(yield* store.uploadedFiles(mailId))],
        panelHashes,
        pageHashes,
      };
    }).pipe(store.read("mailbox.file"));
    const found = named.find((each) => each.sha256 === sha256);
    if (found === undefined || !(yield* files.isHere(sha256))) {
      return yield* new MailNotFoundError({ mailId });
    }
    return {
      path: files.pathOf(sha256),
      fileName: found.name,
      mimeType: found.mimeType,
      ...(panelHashes.has(sha256) ? { composerPanel: true } : {}),
      ...(pageHashes.has(sha256) ? { page: true } : {}),
    };
  });

  const logged = (what: string) => Effect.tapCause((cause) => Effect.logWarning(what, { cause }));

  const settleDue = Effect.gen(function* () {
    const now = yield* nowIso;
    const due = yield* store.dueBy(now).pipe(store.read("mailbox.settle"));
    const settled = yield* Effect.forEach(due, (mailId) =>
      Effect.gen(function* () {
        const current = yield* store.load(mailId, now);
        const record = yield* store.deliverDueReply(current, now);
        const until = incomingOf(record.standing)?.until ?? null;
        if (until !== null && until <= now) yield* store.update(record, admitted(record, now), now);
        else if (current === record) yield* store.update(record, {}, now);
      }).pipe(
        store.change("mailbox.settle"),
        logged("A mail couldn't be brought to its time."),
        Effect.exit,
      ),
    );
    return settled.every(Exit.isSuccess);
  });

  const pastWriter = Effect.fn("Mailbox.pastWriter")(function* (
    record: MailRecord,
    written: MailWritten | null,
  ) {
    const { id } = record;
    const now = yield* nowIso;
    yield* Effect.gen(function* () {
      const current = yield* store.load(id, now);
      if (incomingOf(current.standing)?.waitsFor !== "writer") return;
      const used = written !== null && !(yield* store.wasOpened(id)) ? written : null;
      yield* store.update(
        current,
        {
          written: used,
          ...(isScreened(record)
            ? {
                standing: withIncoming(current.standing, {
                  state: "incoming",
                  waitsFor: "screener",
                  until: isoAfter(now, SCREENER_TIME),
                }),
                screenerThreadId: screenerChatOf(id),
              }
            : admitted(current, now)),
        },
        now,
      );
      if (used !== null) yield* store.event(id, "written", now);
    }).pipe(store.change("mailbox.written"));
  });

  const write = Effect.fn("Mailbox.write")(function* (record: MailRecord) {
    const { id, envelope } = record;
    const { kind, title, body, questions, cards } = envelope.draft;
    const written = yield* writer
      .write({ id, kind, title, body, questions: questions.map(withoutPrediction), cards })
      .pipe(Effect.timeoutOption(WRITER_TIME), Effect.map(Option.getOrNull));
    yield* pastWriter(record, written);
  });

  const screen = Effect.fn("Mailbox.screen")(function* (record: MailRecord) {
    const { id } = record;
    const askedAt = yield* nowIso;
    const open = yield* Effect.gen(function* () {
      const { mails } = yield* store.inQueue;
      const ids = mails.filter(mailNeedsAttention).map(({ id }) => id);
      return yield* Effect.forEach(ids, (id) => store.load(id, askedAt));
    }).pipe(store.read("mailbox.screen"));
    const isScreening = yield* screener
      .wake({ mail: toScreen(record), open: open.flatMap(openForScreener) })
      .pipe(Effect.timeoutOption(WAKE_TIME), Effect.map(Option.getOrElse(() => false)));
    if (isScreening) return;
    const now = yield* nowIso;
    yield* Effect.gen(function* () {
      const current = yield* store.load(id, now);
      if (incomingOf(current.standing)?.waitsFor !== "screener") return;
      yield* store.update(current, admitted(current, now), now);
    }).pipe(store.change("mailbox.unscreened"));
  });

  const intakes = yield* Semaphore.make(INTAKES_AT_ONCE);
  const beingScreened = new Set<MailId>();

  const takeIn = Effect.fn("Mailbox.takeIn")(function* (mailId: MailId) {
    const load = Effect.flatMap(nowIso, (now) => store.load(mailId, now)).pipe(
      store.read("mailbox.takeIn"),
    );
    const arrived = yield* load;
    const isForWriter = incomingOf(arrived.standing)?.waitsFor === "writer";
    const isInT3sWords = senderKindOf(arrived) === "t3";
    if (isForWriter && isInT3sWords) yield* pastWriter(arrived, null);
    yield* Effect.gen(function* () {
      if (isForWriter && !isInT3sWords) yield* write(arrived);
      const seen = yield* load;
      if (incomingOf(seen.standing)?.waitsFor !== "screener" || beingScreened.has(mailId)) return;
      yield* screen(seen);
      beingScreened.add(mailId);
    }).pipe(intakes.withPermit);
  });

  const notify = Effect.fn("Mailbox.notify")(function* (
    { eventId, mailId, reached: reachedBefore }: MailStore.PendingNotice,
    now: IsoDateTime,
  ) {
    const { record, openCount } = yield* Effect.gen(function* () {
      const { mails } = yield* store.inQueue;
      return {
        record: yield* store.load(mailId, now),
        openCount: mails.filter(mailNeedsAttention).length,
      };
    }).pipe(store.read("mailbox.notify"));
    if (record.standing.state !== "open" || waitingOnAgent(record) !== undefined) return false;
    const { kind, title } = record.envelope.draft;
    const agentMessages = agentMessagesOf(record);
    const body =
      agentMessages.length === 1 && record.written !== null
        ? record.written.message
        : (agentMessages.at(-1)?.body ?? "");
    const { reached } = yield* push.notify(
      {
        mailId,
        kind,
        title: record.written?.title ?? title,
        message: stripNotificationMarkdown(body),
        openCount,
      },
      {
        reached: reachedBefore,
        onReached: (endpoint) =>
          store
            .noticeReached(eventId, endpoint)
            .pipe(
              store.keep("mailbox.noticeReached"),
              logged("A device's announcement couldn't be noted."),
              Effect.ignore,
            ),
      },
    );
    return reached + reachedBefore.length > 0;
  });

  const announce = Effect.fn("Mailbox.announce")(function* (notice: MailStore.PendingNotice) {
    const now = yield* nowIso;
    const isTimely = now <= isoAfter(notice.queuedAt, NOTICE_TIME);
    const isNotified = isTimely && (yield* notify(notice, now));
    yield* Effect.gen(function* () {
      if (isNotified) yield* store.event(notice.mailId, "notified", now);
      yield* store.noticeGiven(notice.eventId);
    }).pipe(store.keep("mailbox.noticeGiven"));
  });

  const beingTakenIn = new Set<MailId>();
  let lastNotice = 0;
  const lookAround = Effect.gen(function* () {
    const isAllSettled = yield* settleDue;
    const waiting = yield* store.awaitingIntake.pipe(store.read("mailbox.awaitingIntake"));
    for (const mailId of beingScreened) {
      if (!waiting.includes(mailId)) beingScreened.delete(mailId);
    }
    for (const mailId of waiting) {
      if (beingTakenIn.has(mailId)) continue;
      beingTakenIn.add(mailId);
      yield* takeIn(mailId).pipe(
        logged("A new mail couldn't be prepared."),
        Effect.ignoreCause,
        Effect.ensuring(Effect.sync(() => beingTakenIn.delete(mailId))),
        Effect.forkScoped,
      );
    }
    const notices = yield* store.noticesAfter(lastNotice).pipe(store.read("mailbox.notices"));
    for (const notice of notices) {
      lastNotice = notice.eventId;
      yield* announce(notice).pipe(
        logged("A new mail couldn't be announced."),
        Effect.ignoreCause,
        Effect.forkScoped,
      );
    }
    return isAllSettled ? Duration.zero : RETRY_PAUSE;
  });

  const napUntilNews = Effect.fn("Mailbox.nap")(function* (
    subscription: PubSub.Subscription<void>,
    shortest: Duration.Duration,
  ) {
    const next = yield* store.nextWake.pipe(store.read("mailbox.nextWake"));
    const now = yield* nowIso;
    const untilNext = next === null ? Number.POSITIVE_INFINITY : Date.parse(next) - Date.parse(now);
    const nap = Math.max(
      Duration.toMillis(shortest),
      Math.min(untilNext, Duration.toMillis(LONGEST_NAP)),
    );
    if (nap > 0)
      yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(Duration.millis(nap)));
  });

  yield* forkParked(
    Effect.gen(function* () {
      const subscription = yield* store.changes;
      return yield* lookAround.pipe(
        Effect.flatMap((shortest) => napUntilNews(subscription, shortest)),
        logged("The mailbox couldn't look after its mail."),
        Effect.catchCause(() => Effect.sleep(RETRY_PAUSE)),
        Effect.forever,
      );
    }),
  );

  return Mailbox.of({
    changes,
    get,
    closed,
    reply,
    saveDraft,
    draftVerdict: replyKinds.draftVerdict,
    delay,
    done,
    undo,
    addFile,
    opened,
    left,
    guidelines,
    file,
  });
});

export const layer = Layer.effect(Mailbox, make);
