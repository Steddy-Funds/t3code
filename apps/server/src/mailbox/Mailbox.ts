import {
  type IsoDateTime,
  type MailAddFileInput,
  MailAlreadyClosedError,
  MailAttachmentNotFoundError,
  type MailboxError,
  MailboxNotAvailableError,
  type MailboxSnapshot,
  MailboxStorageError,
  MailCannotScopeError,
  type MailClosedInput,
  type MailClosedPage,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailFile,
  type MailFileHash,
  type MailForThreadInput,
  type MailForThreadResult,
  type MailGuidelines,
  MailHasQuestionsError,
  type MailHeldResult,
  type MailId,
  type MailInput,
  MailMessageIdReusedError,
  MailMovedOnError,
  MailNotFoundError,
  MailNotYourTurnError,
  mailOpenAsks,
  type MailProjectIcon,
  type MailReplyInput,
  mailReplyProblem,
  MailReplyRefusedError,
  mailReplyTakesTurn,
  type MailSaveDraftInput,
  type MailSeenInput,
  type MailSetScopeInput,
  type MailSetScopeResult,
  type MailUndoInput,
  MailUndoNotNewestError,
  MailUndoTooLateError,
  type MailUserMessage,
  withoutPrediction,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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
import {
  agentMessagesOf,
  draftWithoutClick,
  isPastUndo,
  mailDetailOf,
  type MailRecord,
  messagesOf,
  newestAgentSeq,
  nextSeq,
  standsStill,
  userSaidWith,
} from "./mailRecord.ts";
import * as MailScreener from "./MailScreener.ts";
import { incomingOf, isUsersTurn, type StoredStanding, withIncoming } from "./mailStanding.ts";
import * as MailStore from "./MailStore.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxStore from "./OutboxStore.ts";

const UNDO_TIME = Duration.seconds(10);
const WRITER_TIME = Duration.seconds(90);
const SCREENER_TIME = Duration.minutes(5);
const LONGEST_NAP = Duration.minutes(1);
const INTAKES_AT_ONCE = 4;
const CLOSED_PAGE = 50;
const FILE_HEADER_BYTES = 4_096;

export interface StoredMailFile {
  readonly path: string;
  readonly fileName: string;
  readonly mimeType: string;
}

export class Mailbox extends Context.Service<
  Mailbox,
  {
    readonly changes: Stream.Stream<MailboxSnapshot, MailboxError>;
    readonly get: (input: MailInput) => Effect.Effect<MailDetail, MailNotFoundError | MailboxError>;
    readonly closed: (input: MailClosedInput) => Effect.Effect<MailClosedPage, MailboxError>;
    readonly forThread: (
      input: MailForThreadInput,
    ) => Effect.Effect<MailForThreadResult, MailboxError>;
    readonly setScope: (
      input: MailSetScopeInput,
    ) => Effect.Effect<
      MailSetScopeResult,
      MailNotFoundError | MailAlreadyClosedError | MailCannotScopeError | MailboxError
    >;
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
    ) => Effect.Effect<void, MailNotFoundError | MailboxError>;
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

const queueTimeOf = ({ arrivedAt, envelope }: MailRecord, now: IsoDateTime) => {
  const { deliverAt } = envelope.draft;
  return deliverAt !== undefined && deliverAt > arrivedAt ? deliverAt : now;
};

const admitted = (record: MailRecord, now: IsoDateTime) => ({
  standing: withIncoming(record.standing, { state: "open" }),
  queuedAt: record.queuedAt ?? queueTimeOf(record, now),
});

const screenedKindOf = ({ envelope, origin }: MailRecord) => {
  const claimed = envelope.from.origin;
  return MailScreener.screenedKind({
    kind: envelope.draft.kind,
    origin: claimed === "t3" && origin.arrivedOver.via === "link" ? "internal" : claimed,
  });
};

const sameFile = (left: MailFile, right: MailFile) =>
  left.sha256 === right.sha256 &&
  left.name === right.name &&
  left.mimeType === right.mimeType &&
  left.bytes === right.bytes;

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const store = yield* MailStore.MailStore;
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
    const { mails, threadMails, closedRevision, newIcons, stuck } = yield* Effect.gen(function* () {
      const rows = yield* store.inQueue;
      const wanted = new Set(
        [...rows.mails, ...rows.threadMails].flatMap(({ iconId }) => iconId ?? []),
      );
      const missing = [...wanted].filter((iconId) => !sentIcons.has(iconId));
      return {
        ...rows,
        newIcons: yield* store.icons(missing),
        stuck: yield* outbox.stuck,
      };
    }).pipe(store.read("mailbox.changes"));
    for (const iconId of Object.keys(newIcons)) sentIcons.add(iconId);
    const counted = (state: MailboxSnapshot["mails"][number]["status"]["state"]) =>
      mails.filter(({ status }) => status.state === state).length;
    return {
      now,
      mails,
      threadMails,
      newIcons,
      counts: { open: counted("open"), incoming: counted("incoming") },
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
    scope,
    rootThread,
  }) {
    const page = yield* store.closedPage({
      cursor,
      limit,
      ...(scope === undefined ? {} : { scope }),
      ...(rootThread === undefined ? {} : { rootThread }),
    });
    const wanted = new Set(page.mails.flatMap(({ iconId }) => iconId ?? []));
    const icons: Readonly<Record<string, MailProjectIcon>> = yield* store.icons([...wanted]);
    return { ...page, icons };
  }, store.read("mailbox.closed"));

  const forThread: Mailbox["Service"]["forThread"] = Effect.fn("Mailbox.forThread")(function* ({
    rootThread,
  }) {
    const mails = yield* store.forThread(rootThread);
    const wanted = new Set(mails.flatMap(({ iconId }) => iconId ?? []));
    const icons: Readonly<Record<string, MailProjectIcon>> = yield* store.icons([...wanted]);
    return { mails, icons };
  }, store.read("mailbox.forThread"));

  const setScope: Mailbox["Service"]["setScope"] = Effect.fn("Mailbox.setScope")(function* ({
    mailId,
    scope,
    reason,
  }) {
    const now = yield* nowIso;
    const record = yield* shown(mailId, now);
    const { standing } = record;
    if (standing.state === "held" || standing.state === "closed") {
      return yield* new MailAlreadyClosedError({ mailId, outcome: standing.outcome });
    }
    if (record.scope === scope) {
      return { scope, changed: false, escalation: record.escalation };
    }
    if (scope === "global") {
      const escalation = {
        at: now,
        by: "user" as const,
        ...(reason === undefined ? {} : { reason }),
      };
      yield* store.update(
        record,
        {
          scope: "global",
          escalation,
          ...(standing.state === "open" ? { queuedAt: now } : {}),
        },
        now,
      );
      yield* store.event(mailId, "escalated", now);
      yield* outbox.updateScope({
        mailId,
        scope: "global",
        escalation,
        escalationDeliveredAt: now,
      });
      return { scope: "global" as const, changed: true, escalation };
    }
    if (record.rootThread === null) {
      return yield* new MailCannotScopeError({
        mailId,
        problem: "This mail is not tied to a root thread.",
      });
    }
    yield* store.update(record, { scope: "thread", escalation: null }, now);
    yield* store.event(mailId, "demoted", now);
    yield* outbox.updateScope({
      mailId,
      scope: "thread",
      escalation: null,
      escalationDeliveredAt: null,
    });
    return { scope: "thread" as const, changed: true, escalation: null };
  }, store.change("mailbox.setScope"));

  const takeReply = Effect.fn("Mailbox.takeReply")(function* (
    { mailId, messageId, lastSeen, reply }: MailReplyInput["mails"][number],
    {
      now,
      ...sentFrom
    }: Pick<MailUserMessage, "surface" | "bundle"> & { readonly now: IsoDateTime },
  ) {
    const record = yield* shown(mailId, now);
    const known = userSaidWith(record, messageId);
    if (known !== undefined && Equal.equals(known.message.reply, reply)) return known.deliverAfter;
    if (known !== undefined || (yield* store.mailOfMessage(messageId)) !== null) {
      return yield* new MailMessageIdReusedError({ mailId, messageId });
    }
    const newest = newestAgentSeq(record);
    if (lastSeen < newest) return yield* new MailMovedOnError({ mailId, newest });
    if (mailReplyTakesTurn(reply) && !isUsersTurn(record.standing)) {
      return yield* new MailNotYourTurnError({ mailId });
    }
    const problem = mailReplyProblem(messagesOf(record), reply);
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
      reply,
    };
    const said = yield* store.addUserMessage(record, message, undoUntil);
    const { standing } = record;
    const staysClosed =
      standing.state === "closed" &&
      (standing.outcome === "withdrawn" || standing.outcome === "returned");
    yield* store.update(
      said,
      staysClosed
        ? {}
        : {
            standing: {
              state: "held",
              outcome: "answered",
              by: messageId,
              since: now,
              surface: sentFrom.surface,
              undoUntil,
              before: standing,
            },
          },
      now,
    );
    yield* store.putDraft(mailId, null);
    yield* store.event(mailId, "replied", now, { surface: sentFrom.surface, messageId });
    return undoUntil;
  });

  const reply: Mailbox["Service"]["reply"] = Effect.fn("Mailbox.reply")(function* ({
    mails,
    surface,
  }) {
    const now = yield* nowIso;
    const held = yield* Effect.forEach(mails, (send, index) =>
      takeReply(send, {
        now,
        surface,
        ...(mails.length > 1 ? { bundle: { mails: mails.length, row: index + 1 } } : {}),
      }),
    );
    return {
      now,
      undoUntil: held.reduce((latest, until) => (until > latest ? until : latest)),
    };
  }, store.change("mailbox.reply"));

  const saveDraft: Mailbox["Service"]["saveDraft"] = Effect.fn("Mailbox.saveDraft")(function* ({
    mailId,
    newest,
    reply,
  }) {
    const now = yield* nowIso;
    const record = yield* shown(mailId, now);
    if (messagesOf(record).some(({ by, seq }) => by === "user" && seq > newest)) return;
    yield* store.putDraft(mailId, draftWithoutClick(reply, now));
  }, store.keep("mailbox.saveDraft"));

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
          if (mailOpenAsks(messagesOf(record)).questions.length > 0) {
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
    yield* store.update(
      undone,
      standing.state === "held" && standing.by === messageId ? { standing: standing.before } : {},
      now,
    );
    if ((yield* store.draft(mailId)) === null) {
      yield* store.putDraft(mailId, draftWithoutClick(said.message.reply, now));
    }
    yield* store.event(mailId, "undone", now, { messageId });
  });

  const undo: Mailbox["Service"]["undo"] = Effect.fn("Mailbox.undo")(function* ({ mails }) {
    const now = yield* nowIso;
    yield* Effect.forEach(
      mails,
      ({ mailId, messageId }) =>
        Effect.flatMap(shown(mailId, now), (record) =>
          messageId === null ? undoDone(record, now) : undoMessage(record, messageId, now),
        ),
      { discard: true },
    );
  }, store.change("mailbox.undo"));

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
    const named = yield* Effect.gen(function* () {
      const record = yield* shown(mailId, now);
      const said = record.said.flatMap((each) =>
        each.by === "agent" ? each.message.files : each.message.reply.files,
      );
      return [...said, ...(yield* store.uploadedFiles(mailId))];
    }).pipe(store.read("mailbox.file"));
    const found = named.find((each) => each.sha256 === sha256);
    if (found === undefined || !(yield* files.isHere(sha256))) {
      return yield* new MailNotFoundError({ mailId });
    }
    return { path: files.pathOf(sha256), fileName: found.name, mimeType: found.mimeType };
  });

  const settleDue = Effect.gen(function* () {
    const now = yield* nowIso;
    const due = yield* store.dueBy(now).pipe(store.read("mailbox.settle"));
    yield* Effect.forEach(
      due,
      (mailId) =>
        Effect.gen(function* () {
          const record = yield* store.load(mailId, now);
          const until = incomingOf(record.standing)?.until ?? null;
          const isWaitOver = until !== null && until <= now;
          yield* store.update(record, isWaitOver ? admitted(record, now) : {}, now);
        }).pipe(store.change("mailbox.settle")),
      { discard: true },
    );
  });

  const write = Effect.fn("Mailbox.write")(function* (record: MailRecord) {
    const { id, envelope } = record;
    const { kind, title, body, questions } = envelope.draft;
    const written = yield* writer
      .write({ id, kind, title, body, questions: questions.map(withoutPrediction) })
      .pipe(Effect.timeoutOption(WRITER_TIME), Effect.map(Option.getOrNull));
    const now = yield* nowIso;
    yield* Effect.gen(function* () {
      const current = yield* store.load(id, now);
      if (incomingOf(current.standing)?.waitsFor !== "writer") return;
      const used = written !== null && !(yield* store.wasOpened(id)) ? written : null;
      const isScreened = current.scope === "global" && screenedKindOf(record) !== null;
      yield* store.update(
        current,
        {
          written: used,
          ...(isScreened
            ? {
                standing: withIncoming(current.standing, {
                  state: "incoming",
                  waitsFor: "screener",
                  until: isoAfter(now, SCREENER_TIME),
                }),
              }
            : admitted(current, now)),
        },
        now,
      );
      if (used !== null) yield* store.event(id, "written", now);
    }).pipe(store.change("mailbox.written"));
  });

  const toScreen = (record: MailRecord) => {
    const { id, envelope, origin } = record;
    const { title, questions } = envelope.draft;
    const kind = screenedKindOf(record);
    return kind === null
      ? null
      : {
          id,
          kind,
          title,
          questions: questions.map(withoutPrediction),
          origin,
          sentAt: envelope.sentAt,
        };
  };

  const screen = Effect.fn("Mailbox.screen")(function* (record: MailRecord) {
    const mail = toScreen(record);
    const askedAt = yield* nowIso;
    const open = yield* Effect.gen(function* () {
      const { mails } = yield* store.inQueue;
      const ids = mails.flatMap(({ id, status }) => (status.state === "open" ? [id] : []));
      return yield* Effect.forEach(ids, (id) => store.load(id, askedAt));
    }).pipe(store.read("mailbox.screen"));
    const by =
      mail === null
        ? null
        : yield* screener
            .wake({
              mail: { ...mail, body: record.envelope.draft.body },
              open: open.flatMap((each) => toScreen(each) ?? []),
            })
            .pipe(Effect.timeoutOption(SCREENER_TIME), Effect.map(Option.getOrNull));
    const now = yield* nowIso;
    yield* Effect.gen(function* () {
      const current = yield* store.load(record.id, now);
      if (incomingOf(current.standing)?.waitsFor !== "screener") return;
      yield* store.update(
        current,
        by === null ? admitted(current, now) : { screenerThreadId: by },
        now,
      );
    }).pipe(store.change("mailbox.screened"));
  });

  const takeIn = Effect.fn("Mailbox.takeIn")(function* (mailId: MailId) {
    const load = Effect.flatMap(nowIso, (now) => store.load(mailId, now)).pipe(
      store.read("mailbox.takeIn"),
    );
    const arrived = yield* load;
    if (incomingOf(arrived.standing)?.waitsFor === "writer") yield* write(arrived);
    const seen = yield* load;
    if (incomingOf(seen.standing)?.waitsFor === "screener" && seen.screenerThreadId === null) {
      yield* screen(seen);
    }
  });

  const notify = Effect.fn("Mailbox.notify")(function* (mailId: MailId) {
    const now = yield* nowIso;
    const { record, openCount } = yield* Effect.gen(function* () {
      const { mails } = yield* store.inQueue;
      return {
        record: yield* store.load(mailId, now),
        openCount: mails.filter(({ status }) => status.state === "open").length,
      };
    }).pipe(store.read("mailbox.notify"));
    if (
      record.standing.state !== "open" ||
      record.scope !== "global" ||
      (record.escalation?.by === "user" && record.queuedAt === record.escalation.at)
    ) {
      return;
    }
    const { kind, title } = record.envelope.draft;
    const { reached } = yield* push.notify({
      mailId,
      kind,
      title: record.written?.title ?? title,
      message: agentMessagesOf(record).at(-1)?.body ?? "",
      openCount,
    });
    if (reached > 0) yield* store.keep("mailbox.notified")(store.event(mailId, "notified", now));
  });

  const intakes = yield* Semaphore.make(INTAKES_AT_ONCE);
  const beingTakenIn = new Set<MailId>();
  let lastNotice = yield* store.lastEventId.pipe(store.read("mailbox.lastEvent"));
  const logged = (what: string) => Effect.tapCause((cause) => Effect.logWarning(what, { cause }));

  const lookAround = Effect.gen(function* () {
    yield* settleDue;
    const waiting = yield* store.awaitingIntake.pipe(store.read("mailbox.awaitingIntake"));
    for (const mailId of waiting) {
      if (beingTakenIn.has(mailId)) continue;
      beingTakenIn.add(mailId);
      yield* intakes
        .withPermit(takeIn(mailId))
        .pipe(
          logged("A new mail couldn't be prepared."),
          Effect.ignoreCause,
          Effect.ensuring(Effect.sync(() => beingTakenIn.delete(mailId))),
          Effect.forkScoped,
        );
    }
    const queued = yield* store.queuedSince(lastNotice).pipe(store.read("mailbox.queued"));
    for (const { eventId, mailId } of queued) {
      lastNotice = eventId;
      yield* notify(mailId).pipe(
        logged("A new mail couldn't be announced."),
        Effect.ignoreCause,
        Effect.forkScoped,
      );
    }
  });

  const napUntilNews = Effect.fn("Mailbox.nap")(function* (
    subscription: PubSub.Subscription<void>,
  ) {
    const now = yield* nowIso;
    const next = yield* store.nextWake.pipe(store.read("mailbox.nextWake"));
    const untilNext = next === null ? Number.POSITIVE_INFINITY : Date.parse(next) - Date.parse(now);
    const nap = Math.max(0, Math.min(untilNext, Duration.toMillis(LONGEST_NAP)));
    yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(Duration.millis(nap)));
  });

  yield* forkParked(
    Effect.gen(function* () {
      const subscription = yield* store.changes;
      return yield* Effect.andThen(lookAround, napUntilNews(subscription)).pipe(
        logged("The mailbox couldn't look after its mail."),
        Effect.catchCause(() => Effect.sleep(Duration.seconds(5))),
        Effect.forever,
      );
    }),
  );

  return Mailbox.of({
    changes,
    get,
    closed,
    forThread,
    setScope,
    reply,
    saveDraft,
    delay: Effect.fn("Mailbox.delay")(() =>
      Effect.fail(new MailboxNotAvailableError({ operation: "mailbox.delay" })),
    ),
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
