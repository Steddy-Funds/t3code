import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailAgentName, mailQueue } from "@t3tools/client-runtime/state/mailbox";
import { isBundleMailTheirs } from "@t3tools/client-runtime/state/mailDictation";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
import {
  EMPTY_MAIL_REPLY,
  isMailReplyEmpty,
  mailDraftReply,
  type MailMessages,
  mailTakesDone,
  newestAgentSeq,
  openMailReply,
  withMailAnswer,
} from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  MAIL_REPLY_MAX_CHARS,
  type MailAnswer,
  type MailComment,
  type MailDetail,
  type MailFile,
  type MailId,
  mailIsMoney,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  isVoiceSendPending,
  type SpokenSubmission,
  useIsVoiceSendPending,
  withdrawVoiceSubmissions,
} from "~/speech/voiceInputSession";
import { mailboxEnvironment } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../../ui/toast";
import {
  parseMailAnswerVoiceOwnerKey,
  toastUnsavedWords,
  useDivertOutsidePickedQuestion,
  useToastDraftChangedElsewhere,
  useToastLeftBeforeSending,
} from "../mailDictation";
import {
  captureMailDraftOutsideBaseline,
  changeMailDraft,
  hasOutsideDraftChange,
  mailDraftBasedOn,
  type MailDraftOutsideBaseline,
  readLoadedMail,
  readMailDraft,
  resumeMailDraft,
  useExternalMailDraftVersions,
  useLocalMailDrafts,
} from "../mailDraft";
import {
  finishMailBatch,
  isAnyMailSending,
  MAIL_SURFACE,
  type MailSendResult,
  sendMailBatch,
  useIsAnyMailSending,
} from "../mailSend";
import { mailKey } from "../mailStorage";
import { type MailUpload, stopMailUpload, useMailUploadsByMail } from "../mailUploads";
import { useMailboxAway } from "../useMailboxAway";
import { readMailTurn, useAttachMailFiles, useToastUnclearMailSend } from "../useMailReply";
import {
  readBundleRowActions,
  setBundleRowAction,
  type StoredBundleRowAction,
  useBundleRowActions,
} from "./bundleRowActions";
import {
  buildBundleReplyEntries,
  type BundleRowReplySource,
  type BundleSendSnapshot,
  bundleSnapshotDrift,
  type BundleSnapshotDrift,
  bundleVoiceOwnerKey,
  bundleYesAllPlan,
  type BundleYesAllPlan,
  captureBundleSendSnapshot,
  composeBundleRowText,
  draftCarriesSharedText,
  offeredBundleRowActions,
  type OpenMailBundleSummary,
  splitBundleDraftTexts,
  stripSharedSuffix,
} from "@t3tools/client-runtime/state/mailBundle";

export interface BundleRowState {
  readonly index: number;
  readonly summary: OpenMailBundleSummary["mails"][number];
  readonly agent: string;
  readonly detail: MailDetail | null;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly shownMessages: MailMessages;
  readonly waitingCount: number;
  readonly seen: number;
  readonly openQuestions: ReadonlyArray<OpenMailQuestion>;
  readonly draft: MailReply;
  readonly action: MailReply["action"] | undefined;
  readonly note: string;
  readonly noteLimitError: string | null;
  readonly uploads: ReadonlyArray<MailUpload>;
  readonly usersTurn: boolean;
}

export interface BundleCommentEntry {
  readonly mailId: MailId;
  readonly rowIndex: number;
  readonly agent: string;
  readonly mailTitle: string;
  readonly messages: MailMessages;
  readonly comment: MailComment;
}

export interface BundleFileEntry {
  readonly mailId: MailId;
  readonly rowIndex: number;
  readonly agent: string;
  readonly file: MailFile;
}

export interface BundleUploadEntry {
  readonly mailId: MailId;
  readonly rowIndex: number;
  readonly agent: string;
  readonly upload: MailUpload;
}

export interface BundleBlocker {
  readonly kind: "moved_on" | "refused" | "empty_row" | "action_lost";
  readonly mailId: MailId | null;
  readonly mailIds: ReadonlyArray<MailId>;
  readonly title: string;
  readonly description: string;
}

interface LostBundleAction {
  readonly mailId: MailId;
  readonly mailTitle: string;
  readonly actionLabel: string;
}

type RawBundleBlocker =
  | {
      readonly kind: "moved_on";
      readonly mailId: MailId | null;
      readonly agent: string;
      readonly mailTitle: string;
    }
  | {
      readonly kind: "empty_row";
      readonly mailId: MailId;
      readonly mailTitle: string;
    }
  | {
      readonly kind: "invalid_row";
      readonly mailId: MailId;
      readonly mailTitle: string;
    }
  | {
      readonly kind: "missing_shared";
      readonly mailId: MailId;
      readonly mailTitle: string;
    }
  | {
      readonly kind: "action_lost";
      readonly items: ReadonlyArray<LostBundleAction>;
    }
  | {
      readonly kind: "refused";
      readonly mailId: MailId | null;
      readonly title: string;
      readonly description: string;
    };

export interface BundleRowBridge {
  readonly settleBeforeSend: () => boolean;
  readonly hasPendingComment: () => boolean;
  readonly openTextComment: (commentId: string) => void;
  readonly openCardComment: (comment: MailComment) => boolean;
}

const signingDrafts = (sources: ReadonlyArray<BundleRowReplySource>) =>
  sources.map(({ mail, draft, action }) => ({ id: mail.id, draft, action }));

const EMPTY_MAILS_ATOM = Atom.make<
  ReadonlyArray<Atom.Type<ReturnType<typeof mailboxEnvironment.mail>>>
>([]).pipe(Atom.withLabel("web-mailbox:bundle-mails:empty"));

const bundleMailsAtom = Atom.family((key: string) => {
  const [environmentId, mailIds] = JSON.parse(key) as [EnvironmentId, ReadonlyArray<MailId>];
  const atoms = mailIds.map((mailId) =>
    mailboxEnvironment.mail({ environmentId, input: { mailId } }),
  );
  return Atom.make((get) => atoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web-mailbox:bundle-mails:${key}`),
  );
});

function groupByMailId<T extends { readonly mailId: MailId }>(
  entries: ReadonlyArray<T>,
): ReadonlyMap<MailId, ReadonlyArray<T>> {
  const grouped = new Map<MailId, Array<T>>();
  for (const entry of entries) {
    const list = grouped.get(entry.mailId);
    if (list === undefined) grouped.set(entry.mailId, [entry]);
    else list.push(entry);
  }
  return grouped;
}

export { isBundleMailTheirs };

export function openBundleMailsOf(
  environmentId: EnvironmentId,
  bundleId: string,
  evenIfPutOff: ReadonlySet<MailId> = new Set(),
) {
  const view = Option.getOrNull(
    AsyncResult.value(appAtomRegistry.get(mailboxEnvironment.mailbox(environmentId))),
  );
  if (view === null) return [];
  const putOff = view.mails.filter(
    ({ id, status }) => status.state === "delayed" && evenIfPutOff.has(id),
  );
  return [...mailQueue(view.mails), ...putOff].filter(
    (mail) =>
      isBundleMailTheirs(mail) &&
      mail.bundle?.id === bundleId &&
      !mailIsMoney(mail) &&
      mail.origin.claimed.origin !== "t3",
  );
}

const isWaitingUndoReopen = (
  stored: StoredBundleRowAction | undefined,
  detail: MailDetail,
  summaryRevision: number,
): boolean =>
  stored?.undone === true && (detail.status.state !== "open" || detail.revision < summaryRevision);

export type BundleSharedWriteResult =
  | { readonly ok: true; readonly writtenIds: ReadonlyArray<MailId> }
  | { readonly ok: false; readonly reason: "none_loaded" }
  | { readonly ok: false; readonly reason: "too_long"; readonly rowIndex: number };

export function writeLoadedBundleSharedText({
  environmentId,
  previousShared,
  nextShared,
  rows,
}: {
  readonly environmentId: EnvironmentId;
  readonly previousShared: string;
  readonly nextShared: string;
  readonly rows: ReadonlyArray<{ readonly mailId: MailId; readonly detail: MailDetail | null }>;
}): BundleSharedWriteResult {
  const loaded: Array<{
    readonly mailId: MailId;
    readonly detail: MailDetail;
    readonly index: number;
  }> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.detail !== null && isBundleMailTheirs(row.detail)) {
      loaded.push({ mailId: row.mailId, detail: row.detail, index });
    }
  }
  if (loaded.length === 0) return { ok: false, reason: "none_loaded" };

  const nextTexts = loaded.map(({ mailId, detail }) => {
    const fresh = readMailDraft({ environmentId, mailId }, detail).text;
    const note = stripSharedSuffix(fresh, previousShared);
    return composeBundleRowText(nextShared, note);
  });
  const tooLongOffset = nextTexts.findIndex((value) => value.length > MAIL_REPLY_MAX_CHARS);
  if (tooLongOffset >= 0) {
    return { ok: false, reason: "too_long", rowIndex: loaded[tooLongOffset]!.index };
  }

  for (let offset = 0; offset < loaded.length; offset += 1) {
    const mailId = loaded[offset]!.mailId;
    const nextRowText = nextTexts[offset]!;
    changeMailDraft({ environmentId, mailId }, (before) =>
      before.text === nextRowText ? before : { ...before, text: nextRowText },
    );
  }
  return { ok: true, writtenIds: loaded.map(({ mailId }) => mailId) };
}

export interface CapturedBundleSendSnapshot {
  readonly drift: BundleSendSnapshot;
  readonly sharedText: string;
  readonly outsideBaselines: ReadonlyMap<MailId, MailDraftOutsideBaseline>;
  readonly rowsById: ReadonlyMap<
    MailId,
    {
      readonly draft: MailReply;
      readonly action: MailReply["action"] | undefined;
      readonly note: string;
    }
  >;
}

export type MailBundleControl = ReturnType<typeof useMailBundle>;

export function useMailBundle(
  environmentId: EnvironmentId,
  bundle: OpenMailBundleSummary,
  { onSent }: { readonly onSent: () => void },
) {
  const gt = useGT();
  const m = useMessages();
  const attachFiles = useAttachMailFiles();
  const toastUnclear = useToastUnclearMailSend(true);
  const toastLeftBeforeSending = useToastLeftBeforeSending();
  const toastDraftChangedElsewhere = useToastDraftChangedElsewhere();
  const divertOutsidePickedQuestion = useDivertOutsidePickedQuestion();
  const registry = useContext(RegistryContext);
  const mailIds = bundle.mails.map(({ id }) => id);
  const mailIdsKey = JSON.stringify([environmentId, mailIds]);
  const detailResults = useAtomValue(
    mailIds.length === 0 ? EMPTY_MAILS_ATOM : bundleMailsAtom(mailIdsKey),
  );
  const localDrafts = useLocalMailDrafts();
  const externalDraftVersions = useExternalMailDraftVersions();
  const voiceGroup = bundleVoiceOwnerKey(environmentId, bundle.id);
  const voiceSendPending = useIsVoiceSendPending(voiceGroup);
  const waitingSendBaselinesRef = useRef<ReadonlyMap<MailId, MailDraftOutsideBaseline> | null>(
    null,
  );
  const storedRowActions = useBundleRowActions(environmentId, bundle.id);
  const uploadsByMail = useMailUploadsByMail();
  const sending = useIsAnyMailSending(environmentId, mailIds);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(environmentId));
  const awayReason = useMailboxAway()?.says ?? null;

  const [shownSeqByMail, setShownSeqByMail] = useState<Readonly<Record<string, number>>>({});
  const [rawBlocker, setRawBlocker] = useState<RawBundleBlocker | null>(null);
  const [blockedSends, setBlockedSends] = useState(0);
  const blockSend = (why: RawBundleBlocker) => {
    setRawBlocker(why);
    setBlockedSends((before) => before + 1);
  };
  const [expandedMailIds, setExpandedMailIds] = useState<ReadonlySet<MailId>>(() => new Set());
  const [commentingMailIds, setCommentingMailIds] = useState<ReadonlySet<MailId>>(() => new Set());
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [composerText, setComposerTextState] = useState("");
  const [composerLimitError, setComposerLimitError] = useState<string | null>(null);
  const [rowNoteLimitErrors, setRowNoteLimitErrors] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [pendingRowComment, setPendingRowComment] = useState<{
    readonly mailId: MailId;
    readonly comment: MailComment;
  } | null>(null);
  const [hasPendingRowComment, setHasPendingRowComment] = useState(false);
  const composerTextRef = useRef("");
  const syncedMailIdsRef = useRef<Set<MailId>>(new Set());
  const composerLimitRejectedRef = useRef(false);
  const rowBridgesRef = useRef<Map<MailId, BundleRowBridge>>(new Map());
  const mountedRef = useRef(true);

  const notifyCollapsedOnUnmount = useStableCallback(() => {
    const remaining = openBundleMailsOf(environmentId, bundle.id);
    if (remaining.length === 1) {
      const onlyId = remaining[0]!.id;
      const stored = readBundleRowActions(environmentId, bundle.id)[onlyId];
      if (stored !== undefined) {
        setBundleRowAction(environmentId, bundle.id, onlyId, undefined);
        toastManager.add({
          type: "info",
          title: gt`"${{ action: stored.action.label }}" wasn't kept`,
          description: gt`Only one mail is left in this bundle. Click the button on this mail to send it.`,
        });
      }
    }
    const unsaved = composerTextRef.current;
    if (
      unsaved !== "" &&
      remaining.some(({ id }) => !syncedMailIdsRef.current.has(id)) &&
      !isAnyMailSending(environmentId, mailIds)
    ) {
      toastUnsavedWords({
        title: gt`Couldn't keep shared reply`,
        text: unsaved,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount state for queued dictation sends and notifies if a collapse drops a picked action or unsaved shared words
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      notifyCollapsedOnUnmount();
    };
  }, [notifyCollapsedOnUnmount]);

  const resumeAll = useStableCallback(() => {
    for (const mailId of mailIds) resumeMailDraft({ environmentId, mailId });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes locally stored per-mail drafts once the bundle opens or new mails join
  useEffect(resumeAll, [mailIdsKey, resumeAll]);

  useTellBundleMailsOpen(environmentId, mailIds, canReply);

  const details = bundle.mails.map((_, index) => {
    const result = detailResults[index];
    return result === undefined ? null : AsyncResult.getOrElse(result, () => null);
  });

  const allLoaded = details.every((detail) => detail !== null);

  const builtRows = bundle.mails.map((summary, index) => {
    const result = detailResults[index];
    const detail = details[index] ?? null;
    const key = mailKey({ environmentId, mailId: summary.id });
    const uploads = uploadsByMail[key] ?? [];
    const draft = detail === null ? EMPTY_MAIL_REPLY : mailDraftReply(localDrafts[key], detail);
    const storedAction = storedRowActions[summary.id];
    const hasError = result !== undefined && result._tag === "Failure" && !result.waiting;
    const agent = mailAgentName(summary.origin);

    if (detail === null) {
      return {
        seqUpdate: null as number | null,
        row: {
          index,
          summary,
          agent,
          detail: null,
          isLoading: !hasError,
          hasError,
          shownMessages: [],
          waitingCount: 0,
          seen: 0,
          openQuestions: [],
          draft,
          action: undefined,
          note: "",
          noteLimitError: null,
          uploads,
          usersTurn: true,
        } satisfies BundleRowState,
      };
    }

    const knownSeq = shownSeqByMail[summary.id];
    const agentSeq = newestAgentSeq(detail.messages);
    const hasLiveAction =
      storedAction !== undefined &&
      !isWaitingUndoReopen(storedAction, detail, summary.revision) &&
      storedAction.seq === agentSeq;
    const turn = readMailTurn(
      detail,
      draft,
      knownSeq ?? agentSeq,
      isMailReplyEmpty(draft) && !hasLiveAction && uploads.length === 0,
    );
    const offeredActions = offeredBundleRowActions(detail, turn.messages, turn.answerableQuestions);
    const action =
      hasLiveAction &&
      offeredActions.some(
        ({ id, label }) => id === storedAction.action.id && label === storedAction.action.label,
      )
        ? storedAction.action
        : undefined;

    return {
      seqUpdate: knownSeq === undefined || turn.shownSeq !== knownSeq ? turn.shownSeq : null,
      row: {
        index,
        summary,
        agent,
        detail,
        isLoading: false,
        hasError: false,
        shownMessages: turn.messages,
        waitingCount: turn.waiting.length,
        seen: turn.seen,
        openQuestions: turn.answerableQuestions,
        draft: turn.reply,
        action,
        note: "",
        noteLimitError: rowNoteLimitErrors[summary.id] ?? null,
        uploads,
        usersTurn: turn.usersTurn,
      } satisfies BundleRowState,
    };
  });

  if (allLoaded && !hasLoadedOnce) {
    const initialShared = splitBundleDraftTexts(builtRows.map(({ row }) => row.draft.text)).shared;
    setHasLoadedOnce(true);
    setComposerTextState(initialShared);
  }

  const rows: ReadonlyArray<BundleRowState> = builtRows.map(({ row }) => ({
    ...row,
    note:
      hasLoadedOnce && row.detail !== null ? stripSharedSuffix(row.draft.text, composerText) : "",
  }));
  if (builtRows.some(({ seqUpdate }) => seqUpdate !== null)) {
    const nextSeqs: Record<string, number> = { ...shownSeqByMail };
    for (const { row, seqUpdate } of builtRows) {
      if (seqUpdate !== null) nextSeqs[row.summary.id] = seqUpdate;
    }
    setShownSeqByMail(nextSeqs);
  }

  const setExpanded = (mailId: MailId, open: boolean) => {
    setExpandedMailIds((before) => {
      if (before.has(mailId) === open) return before;
      const next = new Set(before);
      if (open) next.add(mailId);
      else next.delete(mailId);
      return next;
    });
  };

  const reconcileRowActions = useStableCallback(() => {
    const lost: Array<LostBundleAction> = [];
    for (const row of rows) {
      const stored = storedRowActions[row.summary.id];
      if (stored === undefined || row.detail === null) continue;
      if (isWaitingUndoReopen(stored, row.detail, row.summary.revision)) continue;
      if (row.action !== undefined) {
        if (stored.undone === true) {
          setBundleRowAction(environmentId, bundle.id, row.summary.id, {
            action: row.action,
            seq: stored.seq,
          });
        }
        continue;
      }
      setBundleRowAction(environmentId, bundle.id, row.summary.id, undefined);
      if (stored.undone === true) {
        setExpanded(row.summary.id, true);
        lost.push({
          mailId: row.summary.id,
          mailTitle: row.detail.title,
          actionLabel: stored.action.label,
        });
      }
    }
    if (lost.length > 0) {
      setRawBlocker((before) => {
        const existing = before?.kind === "action_lost" ? before.items : [];
        const seenIds = new Set(existing.map((item) => item.mailId));
        return {
          kind: "action_lost",
          items: [...existing, ...lost.filter((item) => !seenIds.has(item.mailId))],
        };
      });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops stale picks when mail state advances and validates Undo-restored picks once each mail catches up
  useEffect(reconcileRowActions, [
    reconcileRowActions,
    storedRowActions,
    detailResults,
    bundle.mails,
  ]);

  const syncLoadedRows = useStableCallback(() => {
    composerTextRef.current = composerText;
    if (!hasLoadedOnce) return;
    const present = new Set(mailIds);
    for (const mailId of syncedMailIdsRef.current) {
      if (!present.has(mailId)) syncedMailIdsRef.current.delete(mailId);
    }
    const syncedDrifted =
      composerText !== "" &&
      !isAnyMailSending(environmentId, mailIds) &&
      rows.some(
        (row) =>
          row.detail !== null &&
          row.detail.status.state === "open" &&
          syncedMailIdsRef.current.has(row.summary.id) &&
          !draftCarriesSharedText(row.draft.text, composerText),
      );
    if (syncedDrifted) {
      const loadedOpenTexts = rows
        .filter((row) => row.detail !== null && row.detail.status.state === "open")
        .map((row) => row.draft.text);
      const nextShared =
        loadedOpenTexts.length >= 2 ? splitBundleDraftTexts(loadedOpenTexts).shared : "";
      composerTextRef.current = nextShared;
      setComposerTextState(nextShared);
      return;
    }
    let firstTooLongRowIndex: number | null = null;
    for (const row of rows) {
      if (row.detail === null) continue;
      const mailId = row.summary.id;
      if (syncedMailIdsRef.current.has(mailId)) continue;
      if (row.detail.status.state !== "open") continue;
      if (composerText === "") {
        syncedMailIdsRef.current.add(mailId);
        continue;
      }
      const fresh = readMailDraft({ environmentId, mailId }, row.detail).text;
      if (draftCarriesSharedText(fresh, composerText)) {
        syncedMailIdsRef.current.add(mailId);
        continue;
      }
      if (!canReply || isAnyMailSending(environmentId, mailIds)) continue;
      const nextText = composeBundleRowText(composerText, fresh);
      if (nextText.length > MAIL_REPLY_MAX_CHARS) {
        if (firstTooLongRowIndex === null) firstTooLongRowIndex = row.index;
        continue;
      }
      changeMailDraft({ environmentId, mailId }, (before) =>
        before.text === nextText ? before : { ...before, text: nextText },
      );
      syncedMailIdsRef.current.add(mailId);
    }
    if (firstTooLongRowIndex !== null) {
      composerLimitRejectedRef.current = true;
      setComposerLimitError(
        gt`Too long for one message. Shorten the shared reply or row ${{ row: firstTooLongRowIndex + 1 }}'s note.`,
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies shared composer text to newly loaded open rows and splits drifted drafts into notes
  useLayoutEffect(syncLoadedRows, [
    syncLoadedRows,
    hasLoadedOnce,
    composerText,
    canReply,
    detailResults,
    localDrafts,
    mailIdsKey,
  ]);

  const sources: ReadonlyArray<BundleRowReplySource> = allLoaded
    ? rows.map((row) => ({
        mail: row.detail!,
        shownMessages: row.shownMessages,
        lastSeen: row.seen,
        draft: row.draft,
        action: row.action,
        openQuestions: row.openQuestions,
      }))
    : [];

  const yesAllPlan: BundleYesAllPlan | null =
    allLoaded && canReply && rows.every((row) => row.usersTurn) ? bundleYesAllPlan(sources) : null;

  const comments: ReadonlyArray<BundleCommentEntry> = rows.flatMap((row) =>
    row.draft.comments
      .filter((comment) => comment.text.trim() !== "")
      .map((comment) => ({
        mailId: row.summary.id,
        rowIndex: row.index,
        agent: row.agent,
        mailTitle: row.detail?.title ?? row.summary.title,
        messages: row.shownMessages,
        comment,
      })),
  );

  const files: ReadonlyArray<BundleFileEntry> = rows.flatMap((row) =>
    filesWithoutMarkedCopies(row.draft).map((file) => ({
      mailId: row.summary.id,
      rowIndex: row.index,
      agent: row.agent,
      file,
    })),
  );

  const uploads: ReadonlyArray<BundleUploadEntry> = rows.flatMap((row) =>
    row.uploads.map((upload) => ({
      mailId: row.summary.id,
      rowIndex: row.index,
      agent: row.agent,
      upload,
    })),
  );

  const totalQuestions = rows.reduce((sum, row) => sum + row.openQuestions.length, 0);
  const answeredQuestions = rows.reduce(
    (sum, row) =>
      sum + row.openQuestions.filter((q) => row.draft.answers[q.id] !== undefined).length,
    0,
  );
  const blocker: BundleBlocker | null = (() => {
    if (rawBlocker === null) return null;
    if (rawBlocker.kind === "action_lost") {
      const { items } = rawBlocker;
      if (items.length === 0) return null;
      if (items.length === 1) {
        const only = items[0]!;
        const rowIndex = rows.findIndex(({ summary }) => summary.id === only.mailId);
        const rowNumber = rowIndex >= 0 ? rowIndex + 1 : null;
        return {
          kind: "action_lost",
          mailId: only.mailId,
          mailIds: [only.mailId],
          title: gt`Couldn't restore "${{ action: only.actionLabel }}" on "${{ mail: only.mailTitle }}"`,
          description:
            rowNumber === null
              ? gt`This row changed after you sent it. Check the latest message before sending again.`
              : gt`Row ${{ row: rowNumber }} changed after you sent it. Check the latest message before sending again.`,
        };
      }
      const named = items
        .map((item) => gt`"${{ action: item.actionLabel }}" on "${{ mail: item.mailTitle }}"`)
        .join(", ");
      return {
        kind: "action_lost",
        mailId: null,
        mailIds: items.map(({ mailId }) => mailId),
        title: gt`Couldn't restore ${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} picked action`,
            other: part`${{ count: items.length }} picked actions`,
          },
        )}`,
        description: gt`${{ items: named }}. Pick other options or edit your reply before sending.`,
      };
    }
    const rowIndex =
      rawBlocker.mailId === null
        ? -1
        : rows.findIndex(({ summary }) => summary.id === rawBlocker.mailId);
    const rowNumber = rowIndex >= 0 ? rowIndex + 1 : null;
    const mailIdsForBlocker = rawBlocker.mailId === null ? [] : [rawBlocker.mailId];
    if (rawBlocker.kind === "moved_on") {
      return {
        kind: "moved_on",
        mailId: rawBlocker.mailId,
        mailIds: mailIdsForBlocker,
        title:
          rawBlocker.mailTitle === ""
            ? gt`Nothing was sent: a mail in this bundle has a new message`
            : gt`${{ agent: rawBlocker.agent }} wrote in "${{ mail: rawBlocker.mailTitle }}"`,
        description:
          rowNumber === null
            ? gt`Nothing was sent. Read the new message, then send again.`
            : gt`Nothing was sent. Read the new message on row ${{ row: rowNumber }}, then send again.`,
      };
    }
    if (rawBlocker.kind === "empty_row") {
      return {
        kind: "empty_row",
        mailId: rawBlocker.mailId,
        mailIds: mailIdsForBlocker,
        title:
          rowNumber === null
            ? gt`"${{ mail: rawBlocker.mailTitle }}" has nothing to send`
            : gt`Row ${{ row: rowNumber }} ("${{ mail: rawBlocker.mailTitle }}") has nothing to send`,
        description: gt`Answer this row or add a note in the composer, then send again.`,
      };
    }
    if (rawBlocker.kind === "invalid_row") {
      return {
        kind: "refused",
        mailId: rawBlocker.mailId,
        mailIds: mailIdsForBlocker,
        title: gt`Nothing was sent: "${{ mail: rawBlocker.mailTitle }}"`,
        description:
          rowNumber === null
            ? gt`Check your answer and try again.`
            : gt`Check your answer on row ${{ row: rowNumber }} and try again.`,
      };
    }
    if (rawBlocker.kind === "missing_shared") {
      return {
        kind: "refused",
        mailId: rawBlocker.mailId,
        mailIds: mailIdsForBlocker,
        title: gt`Nothing was sent: "${{ mail: rawBlocker.mailTitle }}"`,
        description:
          rowNumber === null
            ? gt`This row doesn't have the shared reply. Check its draft before sending again.`
            : gt`Row ${{ row: rowNumber }} doesn't have the shared reply. Check its draft before sending again.`,
      };
    }
    return { ...rawBlocker, mailIds: mailIdsForBlocker };
  })();

  const isAllEmpty =
    rows.every((row) => isMailReplyEmpty(row.draft) && row.action === undefined) &&
    uploads.length === 0;
  const takesDone =
    allLoaded &&
    isAllEmpty &&
    rows.length >= 2 &&
    rows.every(
      (row) =>
        row.detail !== null &&
        mailTakesDone({ status: row.detail.status, messages: row.shownMessages }),
    );

  const refreshMail = (mailId: MailId) => {
    registry.refresh(mailboxEnvironment.mail({ environmentId, input: { mailId } }));
  };

  const setComposerText = (text: string): "ok" | "too_long" | "blocked" => {
    if (!hasLoadedOnce || !canReply || isAnyMailSending(environmentId, mailIds)) return "blocked";
    const written = writeLoadedBundleSharedText({
      environmentId,
      previousShared: composerTextRef.current,
      nextShared: text,
      rows: rows.map((row) => ({ mailId: row.summary.id, detail: row.detail })),
    });
    if (!written.ok) {
      if (written.reason === "too_long") {
        composerLimitRejectedRef.current = true;
        setComposerLimitError(
          gt`Too long for one message. Shorten the shared reply or row ${{ row: written.rowIndex + 1 }}'s note.`,
        );
        return "too_long";
      }
      return "blocked";
    }
    syncedMailIdsRef.current = new Set(written.writtenIds);
    composerTextRef.current = text;
    setComposerTextState(text);
    composerLimitRejectedRef.current = false;
    setComposerLimitError(null);
    setRowNoteLimitErrors({});
    if (rawBlocker?.kind === "empty_row" || rawBlocker?.kind === "missing_shared") {
      setRawBlocker(null);
    }
    return "ok";
  };

  const clearBlockerForMail = (mailId: MailId) => {
    setRawBlocker((before) => {
      if (before === null) return null;
      if (before.kind === "action_lost") {
        const remaining = before.items.filter((item) => item.mailId !== mailId);
        return remaining.length === 0 ? null : { kind: "action_lost", items: remaining };
      }
      if (before.mailId === mailId || before.kind === "empty_row") return null;
      return before;
    });
  };

  const changeRowDraft = (mailId: MailId, update: (reply: MailReply) => MailReply): boolean => {
    if (isAnyMailSending(environmentId, mailIds)) return false;
    changeMailDraft({ environmentId, mailId }, update);
    clearBlockerForMail(mailId);
    return true;
  };

  const setRowAnswer = (mailId: MailId, questionId: string, answer: MailAnswer | null) => {
    changeRowDraft(mailId, (before) => withMailAnswer(before, questionId, answer));
  };

  const toggleRowCombined = (mailId: MailId, answers: MailReply["answers"]) => {
    changeRowDraft(mailId, (before) => {
      const entries = Object.entries(answers);
      const alreadySelected =
        entries.length > 0 &&
        entries.every(([questionId, value]) => Equal.equals(before.answers[questionId], value));
      if (!alreadySelected) {
        return { ...before, answers: { ...before.answers, ...answers } };
      }
      const nextAnswers = { ...before.answers };
      for (const [questionId] of entries) {
        delete nextAnswers[questionId];
      }
      return { ...before, answers: nextAnswers };
    });
  };

  const setRowAction = (mailId: MailId, action: MailReply["action"] | undefined) => {
    if (
      isAnyMailSending(environmentId, mailIds) ||
      isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id))
    )
      return;
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (action !== undefined && row?.detail == null) return;
    setBundleRowAction(
      environmentId,
      bundle.id,
      mailId,
      action === undefined || row?.detail == null
        ? undefined
        : { action, seq: newestAgentSeq(row.detail.messages) },
    );
    clearBlockerForMail(mailId);
  };

  const setRowNote = (mailId: MailId, note: string) => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (
      !hasLoadedOnce ||
      row?.detail == null ||
      !canReply ||
      isAnyMailSending(environmentId, mailIds) ||
      isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id))
    ) {
      return;
    }
    const nextText = composeBundleRowText(composerTextRef.current, note);
    if (nextText.length > MAIL_REPLY_MAX_CHARS) {
      setRowNoteLimitErrors((before) => ({
        ...before,
        [mailId]: gt`Too long for one message. Shorten this note or the shared reply.`,
      }));
      return;
    }
    syncedMailIdsRef.current.add(mailId);
    if (
      !rows.some(
        (each) =>
          each.detail !== null &&
          each.detail.status.state === "open" &&
          !syncedMailIdsRef.current.has(each.summary.id),
      )
    ) {
      composerLimitRejectedRef.current = false;
      setComposerLimitError(null);
    }
    setRowNoteLimitErrors((before) => {
      if (!(mailId in before)) return before;
      const rest = { ...before };
      delete rest[mailId];
      return rest;
    });
    changeRowDraft(mailId, (before) =>
      before.text === nextText ? before : { ...before, text: nextText },
    );
  };

  const removeRowComments = (
    entries: ReadonlyArray<{ readonly mailId: MailId; readonly id: string }>,
  ) => {
    if (isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id))) return;
    for (const [mailId, items] of groupByMailId(entries)) {
      const ids = new Set(items.map(({ id }) => id));
      changeRowDraft(mailId, (before) => ({
        ...before,
        comments: before.comments.filter(({ id }) => !ids.has(id)),
      }));
    }
  };

  const putBackRowComments = (
    entries: ReadonlyArray<{ readonly mailId: MailId; readonly comment: MailComment }>,
  ): boolean => {
    if (
      isAnyMailSending(environmentId, mailIds) ||
      isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id))
    )
      return false;
    for (const [mailId, items] of groupByMailId(entries)) {
      const restored = items.map(({ comment }) => comment);
      changeRowDraft(mailId, (before) => {
        const present = new Set(before.comments.map(({ id }) => id));
        return {
          ...before,
          comments: [...restored.filter(({ id }) => !present.has(id)), ...before.comments],
        };
      });
    }
    return true;
  };

  const addRowFiles = (mailId: MailId, picked: ReadonlyArray<File>) => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (
      !canReply ||
      sending ||
      isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id)) ||
      row?.detail === null ||
      row === undefined
    )
      return;
    attachFiles({
      ref: { environmentId, mailId },
      messages: row.detail.messages,
      existingCount: row.draft.files.length + row.uploads.length,
      files: picked,
    });
  };

  const removeRowFile = (mailId: MailId, fileName: string) => {
    if (isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id))) return;
    changeRowDraft(mailId, (before) => ({
      ...before,
      files: before.files.filter(({ name }) => name !== fileName),
    }));
  };

  const stopRowUpload = (mailId: MailId, upload: MailUpload) => {
    if (isVoiceSendPending(bundleVoiceOwnerKey(environmentId, bundle.id))) return;
    stopMailUpload({ environmentId, mailId }, upload);
  };

  const toggleExpanded = (mailId: MailId) => setExpanded(mailId, !expandedMailIds.has(mailId));

  const setCommenting = (mailId: MailId, open: boolean) => {
    setCommentingMailIds((before) => {
      if (before.has(mailId) === open) return before;
      const next = new Set(before);
      if (open) next.add(mailId);
      else next.delete(mailId);
      return next;
    });
  };

  const syncPendingRowComment = () => {
    setHasPendingRowComment(
      [...rowBridgesRef.current.values()].some((bridge) => bridge.hasPendingComment()),
    );
  };

  const registerRowBridge = (mailId: MailId, bridge: BundleRowBridge | null) => {
    if (bridge === null) rowBridgesRef.current.delete(mailId);
    else rowBridgesRef.current.set(mailId, bridge);
    syncPendingRowComment();
  };

  const settleRowComments = (): boolean => {
    for (const bridge of rowBridgesRef.current.values()) {
      if (!bridge.settleBeforeSend()) return false;
    }
    return true;
  };

  const openRowComment = (mailId: MailId, comment: MailComment) => {
    document
      .querySelector(`[data-mail-bundle-item="${CSS.escape(mailId)}"]`)
      ?.scrollIntoView({ block: "center", inline: "nearest" });
    const bridge = rowBridgesRef.current.get(mailId);
    if (bridge?.openCardComment(comment)) return;
    if (comment.on.what === "text") {
      if (expandedMailIds.has(mailId) && bridge !== undefined) {
        bridge.openTextComment(comment.id);
        return;
      }
      setExpanded(mailId, true);
      setPendingRowComment({ mailId, comment });
      return;
    }
    if (comment.on.what === "question") {
      document
        .querySelector(
          `[data-mail-bundle-item="${CSS.escape(mailId)}"] [data-mail-question="${CSS.escape(comment.on.question)}"]`,
        )
        ?.scrollIntoView({ block: "center", inline: "nearest" });
    }
  };

  const consumePendingRowComment = (mailId: MailId): MailComment | null => {
    if (pendingRowComment?.mailId !== mailId) return null;
    const found = pendingRowComment.comment;
    setPendingRowComment(null);
    return found;
  };

  const showRowWaiting = (mailId: MailId) => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (row?.detail === null || row === undefined) return;
    const newest = newestAgentSeq(row.detail.messages);
    setShownSeqByMail((before) => ({ ...before, [mailId]: Math.max(before[mailId] ?? 0, newest) }));
    setExpanded(mailId, true);
    if (rawBlocker !== null && rawBlocker.kind !== "action_lost" && rawBlocker.mailId === mailId) {
      setRawBlocker(null);
    }
  };

  const rowInfoOf = (mailId: MailId | null) =>
    mailId === null ? undefined : rows.find(({ summary }) => summary.id === mailId);

  const reportMovedOn = (mailId: MailId | null, newest: number) => {
    const row = rowInfoOf(mailId);
    if (mailId !== null) {
      setShownSeqByMail((before) => ({
        ...before,
        [mailId]: Math.max(before[mailId] ?? 0, newest),
      }));
      setExpanded(mailId, true);
      refreshMail(mailId);
    }
    blockSend({
      kind: "moved_on",
      mailId,
      agent: row?.agent ?? "",
      mailTitle: row?.detail?.title ?? row?.summary.title ?? "",
    });
  };

  const settle = (result: MailSendResult, staysOpen = false) => {
    if (result.state === "sent") {
      setRawBlocker(null);
      if (!staysOpen) {
        composerTextRef.current = "";
        setComposerTextState("");
        onSent();
      }
      return;
    }
    if (result.state === "moved_on") {
      reportMovedOn(result.mailId, result.newest);
      return;
    }
    if (result.state === "unclear") {
      toastUnclear(result.what);
      return;
    }
    if (result.state === "refused") {
      const row = rowInfoOf(result.mailId);
      if (result.mailId !== null) refreshMail(result.mailId);
      const mailTitle = row?.detail?.title ?? row?.summary.title;
      blockSend({
        kind: "refused",
        mailId: result.mailId,
        title:
          mailTitle === undefined
            ? gt`Nothing was sent`
            : gt`Nothing was sent: "${{ mail: mailTitle }}"`,
        description: m(result.why),
      });
    }
  };

  const hasBundleOutsideDraftChange = (
    baselines: ReadonlyMap<MailId, MailDraftOutsideBaseline>,
    liveResults?: typeof detailResults,
    liveExternalVersions?: Readonly<Record<string, number>>,
  ): boolean => {
    const detailsById =
      liveResults === undefined
        ? null
        : new Map(
            liveResults.flatMap((result) => {
              const detail = AsyncResult.getOrElse(result, () => null);
              return detail === null ? [] : ([[detail.id, detail]] as const);
            }),
          );
    for (const [mailId, baseline] of baselines) {
      const ref = { environmentId, mailId };
      const detail = detailsById?.get(mailId) ?? readLoadedMail(ref);
      const externalVersion =
        liveExternalVersions === undefined ? undefined : (liveExternalVersions[mailKey(ref)] ?? 0);
      if (hasOutsideDraftChange(ref, baseline, detail, externalVersion)) return true;
    }
    return false;
  };

  const checkOutsideDraftChange = useStableCallback(
    (
      liveResults?: typeof detailResults,
      liveExternalVersions?: Readonly<Record<string, number>>,
    ): boolean => {
      const baselines = waitingSendBaselinesRef.current;
      if (baselines === null || !isVoiceSendPending(voiceGroup)) return false;
      if (!hasBundleOutsideDraftChange(baselines, liveResults, liveExternalVersions)) return false;
      waitingSendBaselinesRef.current = null;
      divertOutsidePickedQuestion(voiceGroup);
      withdrawVoiceSubmissions(new Set([voiceGroup]));
      toastDraftChangedElsewhere();
      return true;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraws a waiting dictated bundle Send when another device changes any row's draft
  useEffect(() => {
    if (!voiceSendPending) {
      waitingSendBaselinesRef.current = null;
      return;
    }
    checkOutsideDraftChange(detailResults, externalDraftVersions);
  }, [voiceSendPending, detailResults, externalDraftVersions, checkOutsideDraftChange]);

  const captureSendSnapshot = (): CapturedBundleSendSnapshot => {
    const latestActions = readBundleRowActions(environmentId, bundle.id);
    const outsideBaselines = new Map<MailId, MailDraftOutsideBaseline>();
    const rowsById = new Map<
      MailId,
      {
        readonly draft: MailReply;
        readonly action: MailReply["action"] | undefined;
        readonly note: string;
      }
    >();
    for (const row of rows) {
      const mail = row.detail;
      if (mail === null) continue;
      outsideBaselines.set(
        mail.id,
        captureMailDraftOutsideBaseline({ environmentId, mailId: mail.id }, mail),
      );
      const stored = latestActions[mail.id];
      const draft = openMailReply(
        readMailDraft({ environmentId, mailId: mail.id }, mail),
        row.openQuestions,
      );
      rowsById.set(mail.id, {
        draft,
        action:
          stored !== undefined &&
          !isWaitingUndoReopen(stored, mail, row.summary.revision) &&
          stored.seq === newestAgentSeq(mail.messages)
            ? stored.action
            : undefined,
        note: stripSharedSuffix(draft.text, composerTextRef.current),
      });
    }
    waitingSendBaselinesRef.current = outsideBaselines;
    return {
      drift: captureBundleSendSnapshot(rows),
      sharedText: composerTextRef.current,
      outsideBaselines,
      rowsById,
    };
  };

  const reportSnapshotDrift = (drift: BundleSnapshotDrift) => {
    if (drift.kind === "moved_on") {
      reportMovedOn(drift.mailId, drift.newest);
      return;
    }
    if (drift.kind === "joined") {
      setExpanded(drift.mailId, true);
      blockSend({
        kind: "refused",
        mailId: drift.mailId,
        title: gt`Nothing was sent: "${{ mail: drift.title }}" joined this bundle`,
        description: gt`Review the new row before sending.`,
      });
      return;
    }
    if (drift.kind === "left") {
      blockSend({
        kind: "refused",
        mailId: null,
        title: gt`Nothing was sent: this bundle changed`,
        description: gt`A mail left this bundle before sending. Review the remaining rows, then send again.`,
      });
      return;
    }
    setExpanded(drift.mailId, true);
    blockSend({
      kind: "refused",
      mailId: drift.mailId,
      title: gt`Nothing was sent: "${{ mail: drift.title }}" changed`,
      description: gt`Review the updated row, then send again.`,
    });
  };

  const [failed, setFailed] = useState<{
    readonly message: string;
    readonly mode: "normal" | "yes_all";
    readonly snapshot: CapturedBundleSendSnapshot;
    readonly drafts: ReturnType<typeof signingDrafts>;
    readonly text: string;
  } | null>(null);
  if (
    failed &&
    (uploads.length > 0 ||
      failed.text !== composerText ||
      bundleSnapshotDrift(failed.snapshot.drift, rows) !== null ||
      !Equal.equals(failed.drafts, signingDrafts(sources)))
  ) {
    setFailed(null);
  }
  const send = useStableCallback(
    async (
      text: string,
      mode: "normal" | "yes_all" = "normal",
      snapshot?: CapturedBundleSendSnapshot,
      offscreenSaved: boolean = true,
      spoken?: SpokenSubmission,
      retry?: { drafts: ReturnType<typeof signingDrafts>; unsigned: boolean },
    ) => {
      if (!mountedRef.current) {
        toastLeftBeforeSending({ title: bundle.title, areWordsKept: offscreenSaved });
        return;
      }
      if (!canReply || awayReason !== null || uploads.length > 0) return;
      if (snapshot !== undefined && hasBundleOutsideDraftChange(snapshot.outsideBaselines)) {
        if (waitingSendBaselinesRef.current === snapshot.outsideBaselines) {
          waitingSendBaselinesRef.current = null;
          toastDraftChangedElsewhere();
        }
        return;
      }
      waitingSendBaselinesRef.current = null;
      if (snapshot !== undefined) {
        const drift = bundleSnapshotDrift(snapshot.drift, rows);
        if (drift !== null) {
          reportSnapshotDrift(drift);
          return;
        }
      }
      if (!allLoaded || composerLimitRejectedRef.current) return;
      if (!settleRowComments()) return;
      const voiceGroup = bundleVoiceOwnerKey(environmentId, bundle.id);
      const spokenAnswer =
        spoken !== undefined && !spoken.diverted
          ? parseMailAnswerVoiceOwnerKey(spoken.ownerKey)
          : null;
      const spokenShared =
        spoken !== undefined && !spoken.diverted && spoken.ownerKey === voiceGroup
          ? spoken.text
          : null;
      const latestActions = readBundleRowActions(environmentId, bundle.id);
      const latestSources: ReadonlyArray<BundleRowReplySource> = rows.map((row) => {
        const mail = row.detail!;
        const captured = retry ? undefined : snapshot?.rowsById.get(mail.id);
        let draft: MailReply;
        let action: MailReply["action"] | undefined;
        if (captured !== undefined) {
          draft = captured.draft;
          action = captured.action;
          if (spokenShared !== null) {
            draft = { ...draft, text: composeBundleRowText(spokenShared, captured.note) };
          } else if (
            spokenAnswer !== null &&
            spokenAnswer.environmentId === environmentId &&
            spokenAnswer.mailId === mail.id &&
            spoken !== undefined
          ) {
            draft = withMailAnswer(draft, spokenAnswer.questionId, { typed: spoken.text });
          }
        } else {
          const stored = latestActions[mail.id];
          draft = openMailReply(
            readMailDraft({ environmentId, mailId: mail.id }, mail),
            row.openQuestions,
          );
          action =
            stored !== undefined &&
            !isWaitingUndoReopen(stored, mail, row.summary.revision) &&
            stored.seq === newestAgentSeq(mail.messages)
              ? stored.action
              : undefined;
        }
        return {
          mail,
          shownMessages: row.shownMessages,
          lastSeen: row.seen,
          draft,
          action,
          openQuestions: row.openQuestions,
        };
      });
      const drafts = signingDrafts(latestSources);
      if (retry && !Equal.equals(drafts, retry.drafts)) {
        setFailed(null);
        return;
      }
      const plan = mode === "yes_all" ? bundleYesAllPlan(latestSources) : null;
      if (mode === "yes_all" && plan === null) return;

      const sharedOnScreen =
        spokenShared ??
        (snapshot !== undefined && !retry ? snapshot.sharedText : text || composerTextRef.current);
      if (sharedOnScreen !== "") {
        const missingShared = latestSources.find(
          ({ draft }) => !draftCarriesSharedText(draft.text, sharedOnScreen),
        );
        if (missingShared !== undefined) {
          const nextShared =
            latestSources.length >= 2
              ? splitBundleDraftTexts(latestSources.map(({ draft }) => draft.text)).shared
              : "";
          composerTextRef.current = nextShared;
          setComposerTextState(nextShared);
          setExpanded(missingShared.mail.id, true);
          blockSend({
            kind: "missing_shared",
            mailId: missingShared.mail.id,
            mailTitle: missingShared.mail.title,
          });
          return;
        }
      }

      const stale = rows.find(
        (row) => row.detail !== null && row.seen < newestAgentSeq(row.detail.messages),
      );
      if (stale?.detail !== null && stale !== undefined) {
        reportMovedOn(stale.summary.id, newestAgentSeq(stale.detail.messages));
        return;
      }

      const built = buildBundleReplyEntries(latestSources, plan?.answersByMailId);
      if (!built.ok) {
        const row = rows[built.rowIndex];
        const mailTitle = row?.detail?.title ?? row?.summary.title ?? "";
        blockSend({
          kind: built.reason === "empty_row" ? "empty_row" : "invalid_row",
          mailId: built.mailId,
          mailTitle,
        });
        return;
      }

      setRawBlocker(null);
      const chipLabel =
        plan === null
          ? sharedOnScreen.trim() || null
          : plan.mode === "all"
            ? gt`Yes to all ${{ count: plan.count }}`
            : gt`Yes to remaining ${{ count: plan.count }}`;
      const allStayOpen = built.entries.every(({ mail, reply }) =>
        isPolicyOnlyReply(mail.messages, reply),
      );
      setFailed(null);
      const result = await sendMailBatch({
        environmentId,
        bundleId: bundle.id,
        entries: built.entries.map((entry) => ({
          ...entry,
          basedOn: mailDraftBasedOn(
            { environmentId, mailId: entry.mail.id },
            snapshot !== undefined && !retry
              ? (readLoadedMail({ environmentId, mailId: entry.mail.id }) ?? entry.mail)
              : entry.mail,
          ),
        })),
        label: chipLabel,
        sendUnsigned: retry?.unsigned ?? false,
      });
      if (result.state === "signing_failed") {
        setFailed({
          message: result.message,
          mode,
          snapshot: snapshot ?? captureSendSnapshot(),
          drafts,
          text: sharedOnScreen,
        });
        return;
      }
      settle(result, allStayOpen);
    },
  );

  const finish = useStableCallback(async (snapshot?: CapturedBundleSendSnapshot) => {
    if (!mountedRef.current || !canReply || awayReason !== null) return;
    if (snapshot !== undefined && hasBundleOutsideDraftChange(snapshot.outsideBaselines)) {
      if (waitingSendBaselinesRef.current === snapshot.outsideBaselines) {
        waitingSendBaselinesRef.current = null;
        toastDraftChangedElsewhere();
      }
      return;
    }
    waitingSendBaselinesRef.current = null;
    if (snapshot !== undefined) {
      const drift = bundleSnapshotDrift(snapshot.drift, rows);
      if (drift !== null) {
        reportSnapshotDrift(drift);
        return;
      }
    }
    if (!takesDone) return;
    const stale = rows.find(
      (row) => row.detail !== null && row.seen < newestAgentSeq(row.detail.messages),
    );
    if (stale?.detail !== null && stale !== undefined) {
      reportMovedOn(stale.summary.id, newestAgentSeq(stale.detail.messages));
      return;
    }
    setRawBlocker(null);
    settle(
      await finishMailBatch({
        environmentId,
        bundleId: bundle.id,
        mails: rows.map((row) => ({ mailId: row.summary.id, lastSeen: row.seen })),
      }),
    );
  });

  return {
    environmentId,
    bundle,
    signing: {
      error: failed?.message,
      retry: (unsigned: boolean) => {
        if (failed)
          void send(composerText, failed.mode, failed.snapshot, true, undefined, {
            drafts: failed.drafts,
            unsigned,
          });
      },
      dismiss: () => setFailed(null),
    },
    rows,
    allLoaded,
    hasLoadedOnce,
    canReply,
    sending,
    awayReason,
    composerText,
    composerLimitError,
    setComposerText,
    yesAllPlan,
    takesDone,
    isAllEmpty,
    totalQuestions,
    answeredQuestions,
    comments,
    files,
    uploads,
    blocker,
    blockedSends,
    dismissBlocker: () => setRawBlocker(null),
    expandedMailIds,
    toggleExpanded,
    setExpanded,
    commentingMailIds,
    setCommenting,
    setRowNote,
    hasPendingRowComment,
    pendingRowComment,
    registerRowBridge,
    syncPendingRowComment,
    settleRowComments,
    openRowComment,
    consumePendingRowComment,
    changeRowDraft,
    setRowAnswer,
    toggleRowCombined,
    setRowAction,
    removeRowComments,
    putBackRowComments,
    addRowFiles,
    removeRowFile,
    stopRowUpload,
    showRowWaiting,
    refreshMail,
    captureSendSnapshot,
    checkOutsideDraftChange,
    send,
    finish,
  };
}

function useTellBundleMailsOpen(
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
  canTell: boolean,
) {
  const opened = useAtomCommand(mailboxEnvironment.opened, { reportFailure: false });
  const left = useAtomCommand(mailboxEnvironment.left, { reportFailure: false });
  const reportedRef = useRef<Set<MailId>>(new Set());
  const mailIdsKey = JSON.stringify(mailIds);

  const sendOpened = useStableCallback(() => {
    if (!canTell) return;
    for (const mailId of mailIds) {
      if (reportedRef.current.has(mailId)) continue;
      reportedRef.current.add(mailId);
      void opened({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
    }
  });

  const sendLeftAll = useStableCallback(() => {
    for (const mailId of reportedRef.current) {
      void left({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
    }
    reportedRef.current.clear();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the mailbox when each mail in the open bundle is opened
  useEffect(sendOpened, [canTell, mailIdsKey, sendOpened]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the mailbox when the user leaves the bundle or hides the page
  useEffect(() => {
    if (!canTell) return;
    window.addEventListener("pagehide", sendLeftAll);
    return () => {
      window.removeEventListener("pagehide", sendLeftAll);
      sendLeftAll();
    };
  }, [canTell, sendLeftAll]);
}
