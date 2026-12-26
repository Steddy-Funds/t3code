import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
import {
  EMPTY_MAIL_REPLY,
  isMailReplyEmpty,
  mailDraftReply,
  type MailMessages,
  mailTakesDone,
  newestAgentSeq,
  newestMailSeq,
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
import { mailboxEnvironment } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../../ui/toast";
import { changeMailDraft, readMailDraft, resumeMailDraft, useLocalMailDrafts } from "../mailDraft";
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
import { readBundleRowActions, setBundleRowAction, useBundleRowActions } from "./bundleRowActions";
import {
  clearPendingBundleShared,
  readPendingBundleShared,
  writeBundleSharedText,
} from "./bundleSharedDraft";
import {
  buildBundleReplyEntries,
  type BundleRowReplySource,
  type BundleSendSnapshot,
  bundleSnapshotDrift,
  type BundleSnapshotDrift,
  bundleYesAllPlan,
  type BundleYesAllPlan,
  captureBundleSendSnapshot,
  composeBundleRowText,
  offeredBundleRowActions,
  type OpenMailBundleSummary,
  splitBundleDraftTexts,
} from "./mailBundle.logic";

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
  const registry = useContext(RegistryContext);
  const mailIds = bundle.mails.map(({ id }) => id);
  const mailIdsKey = JSON.stringify([environmentId, mailIds]);
  const detailResults = useAtomValue(
    mailIds.length === 0 ? EMPTY_MAILS_ATOM : bundleMailsAtom(mailIdsKey),
  );
  const localDrafts = useLocalMailDrafts();
  const storedRowActions = useBundleRowActions(environmentId, bundle.id);
  const uploadsByMail = useMailUploadsByMail();
  const sending = useIsAnyMailSending(environmentId, mailIds);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(environmentId));
  const awayReason = useMailboxAway()?.says ?? null;

  const [shownSeqByMail, setShownSeqByMail] = useState<Readonly<Record<string, number>>>({});
  const [rawBlocker, setRawBlocker] = useState<RawBundleBlocker | null>(null);
  const [expandedMailIds, setExpandedMailIds] = useState<ReadonlySet<MailId>>(() => new Set());
  const [commentingMailIds, setCommentingMailIds] = useState<ReadonlySet<MailId>>(() => new Set());
  const [editingRowNote, setEditingRowNote] = useState<{
    readonly mailId: MailId;
    readonly shared: string;
  } | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [composerLimitError, setComposerLimitError] = useState<string | null>(null);
  const [rowNoteLimitErrors, setRowNoteLimitErrors] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [pendingRowComment, setPendingRowComment] = useState<{
    readonly mailId: MailId;
    readonly comment: MailComment;
  } | null>(null);
  const [hasPendingRowComment, setHasPendingRowComment] = useState(false);
  const composerLimitRejectedRef = useRef(false);
  const rowBridgesRef = useRef<Map<MailId, BundleRowBridge>>(new Map());
  const mountedRef = useRef(true);

  const notifyCollapsedPick = useStableCallback(() => {
    const view = Option.getOrNull(
      AsyncResult.value(appAtomRegistry.get(mailboxEnvironment.mailbox(environmentId))),
    );
    if (view === null) return;
    const remaining = view.mails.filter(
      (mail) =>
        mail.status.state === "open" &&
        mail.bundle?.id === bundle.id &&
        !mailIsMoney(mail) &&
        mail.origin.claimed.origin !== "t3",
    );
    if (remaining.length !== 1) return;
    const onlyId = remaining[0]!.id;
    const stored = readBundleRowActions(environmentId, bundle.id)[onlyId];
    if (stored === undefined) return;
    setBundleRowAction(environmentId, bundle.id, onlyId, undefined);
    toastManager.add({
      type: "info",
      title: gt`"${{ action: stored.action.label }}" wasn't kept`,
      description: gt`Only one mail is left in this bundle. Click the button on this mail to send it.`,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount state for queued dictation sends and notifies if a 2-to-1 collapse drops a picked action
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      notifyCollapsedPick();
    };
  }, [notifyCollapsedPick]);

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
    const mailSeq = newestMailSeq(detail.messages);
    const hasLiveAction =
      storedAction !== undefined && (storedAction.seq === null || storedAction.seq === mailSeq);
    const turn = readMailTurn(
      detail,
      draft,
      knownSeq ?? newestAgentSeq(detail.messages),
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

  const anyLoaded = builtRows.some(({ row }) => row.detail !== null);
  const allSettled = builtRows.every(({ row }) => !row.isLoading);
  const hasPendingForBundle = builtRows.some(
    ({ row }) =>
      row.detail === null &&
      readPendingBundleShared({ environmentId, mailId: row.summary.id })?.bundleId === bundle.id,
  );
  if ((allLoaded || (anyLoaded && allSettled && hasPendingForBundle)) && !hasLoadedOnce) {
    setHasLoadedOnce(true);
  }

  const editingRow =
    editingRowNote === null
      ? undefined
      : builtRows.find(({ row }) => row.summary.id === editingRowNote.mailId)?.row;
  const editingNoteVisible =
    editingRow !== undefined &&
    editingRowNote !== null &&
    (commentingMailIds.has(editingRowNote.mailId) ||
      editingRow.draft.text !== editingRowNote.shared);
  const pinnedShared = editingNoteVisible ? editingRowNote.shared : undefined;
  const loadedIndices: Array<number> = [];
  if (hasLoadedOnce) {
    for (let index = 0; index < builtRows.length; index += 1) {
      if (builtRows[index]!.row.detail !== null) loadedIndices.push(index);
    }
  }
  const loadedSplit = splitBundleDraftTexts(
    loadedIndices.map((index) => builtRows[index]!.row.draft.text),
    pinnedShared,
  );
  const rowNotes = builtRows.map(() => "");
  for (let offset = 0; offset < loadedIndices.length; offset += 1) {
    rowNotes[loadedIndices[offset]!] = loadedSplit.notes[offset] ?? "";
  }
  const composerText = loadedSplit.shared;
  const rows: ReadonlyArray<BundleRowState> = builtRows.map(({ row }, index) => ({
    ...row,
    note: rowNotes[index] ?? "",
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
      const mailSeq = newestMailSeq(row.detail.messages);
      if (stored.seq !== null) {
        if (stored.seq !== mailSeq || row.action === undefined) {
          setBundleRowAction(environmentId, bundle.id, row.summary.id, undefined);
        }
        continue;
      }
      if (row.detail.status.state !== "open" || row.detail.revision < row.summary.revision) {
        continue;
      }
      if (row.action !== undefined) {
        setBundleRowAction(environmentId, bundle.id, row.summary.id, {
          action: row.action,
          seq: mailSeq,
        });
        continue;
      }
      setBundleRowAction(environmentId, bundle.id, row.summary.id, undefined);
      setExpanded(row.summary.id, true);
      lost.push({
        mailId: row.summary.id,
        mailTitle: row.detail.title,
        actionLabel: stored.action.label,
      });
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
  useEffect(reconcileRowActions, [reconcileRowActions, storedRowActions, detailResults]);

  const applyPendingShared = useStableCallback(() => {
    if (!canReply || isAnyMailSending(environmentId, mailIds)) return;
    for (const row of rows) {
      if (row.detail === null) continue;
      const mailId = row.summary.id;
      const pending = readPendingBundleShared({ environmentId, mailId });
      if (pending === null) continue;
      clearPendingBundleShared(environmentId, [mailId]);
      if (pending.bundleId !== bundle.id || pending.text === "") continue;
      const fresh = readMailDraft({ environmentId, mailId }, row.detail).text;
      if (fresh === pending.text || fresh.endsWith(`\n\n${pending.text}`)) continue;
      const nextText = composeBundleRowText(pending.text, fresh);
      if (nextText.length > MAIL_REPLY_MAX_CHARS) {
        composerLimitRejectedRef.current = true;
        setComposerLimitError(
          gt`Too long for one message. Shorten the shared reply or row ${{ row: row.index + 1 }}'s note.`,
        );
        continue;
      }
      composerLimitRejectedRef.current = false;
      setComposerLimitError(null);
      changeMailDraft({ environmentId, mailId }, (before) =>
        before.text === nextText ? before : { ...before, text: nextText },
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies pending shared composer text to a previously unloaded row as soon as its detail loads
  useLayoutEffect(applyPendingShared, [applyPendingShared, detailResults]);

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
              ? gt`This action is no longer offered. Pick another option or edit your reply before sending.`
              : gt`Row ${{ row: rowNumber }} no longer offers this action. Pick another option or edit your reply before sending.`,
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

  const setComposerText = (text: string) => {
    if (!hasLoadedOnce || !canReply || isAnyMailSending(environmentId, mailIds)) return;
    if (editingRowNote !== null) setEditingRowNote(null);
    const written = writeBundleSharedText({
      environmentId,
      bundleId: bundle.id,
      text,
      rows: rows.map((row) => ({ mailId: row.summary.id, detail: row.detail })),
    });
    if (!written.ok) {
      if (written.reason === "too_long") {
        composerLimitRejectedRef.current = true;
        setComposerLimitError(
          gt`Too long for one message. Shorten the shared reply or row ${{ row: written.rowIndex + 1 }}'s note.`,
        );
      }
      return;
    }
    composerLimitRejectedRef.current = false;
    setComposerLimitError(null);
    setRowNoteLimitErrors({});
    if (rawBlocker?.kind === "empty_row") setRawBlocker(null);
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
    if (isAnyMailSending(environmentId, mailIds)) return;
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (action !== undefined && row?.detail == null) return;
    setBundleRowAction(
      environmentId,
      bundle.id,
      mailId,
      action === undefined || row?.detail == null
        ? undefined
        : { action, seq: newestMailSeq(row.detail.messages) },
    );
    clearBlockerForMail(mailId);
  };

  const beginRowNoteEdit = (mailId: MailId) => {
    setEditingRowNote({ mailId, shared: composerText });
  };

  const endRowNoteEdit = (mailId: MailId) => {
    setEditingRowNote((before) => (before?.mailId === mailId ? null : before));
  };

  const setRowNote = (mailId: MailId, note: string) => {
    if (!allLoaded || !canReply || isAnyMailSending(environmentId, mailIds)) return;
    const freshTexts = rows.map(
      (row) => readMailDraft({ environmentId, mailId: row.summary.id }, row.detail).text,
    );
    const activeShared = editingRowNote?.mailId === mailId ? editingRowNote.shared : undefined;
    const { shared } = splitBundleDraftTexts(freshTexts, activeShared);
    const nextText = composeBundleRowText(shared, note);
    if (nextText.length > MAIL_REPLY_MAX_CHARS) {
      setRowNoteLimitErrors((before) => ({
        ...before,
        [mailId]: gt`Too long for one message. Shorten this note or the shared reply.`,
      }));
      return;
    }
    composerLimitRejectedRef.current = false;
    setComposerLimitError(null);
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
    if (isAnyMailSending(environmentId, mailIds)) return false;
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
    if (!canReply || sending || row?.detail === null || row === undefined) return;
    attachFiles({
      ref: { environmentId, mailId },
      messages: row.detail.messages,
      existingCount: row.draft.files.length + row.uploads.length,
      files: picked,
    });
  };

  const removeRowFile = (mailId: MailId, fileName: string) => {
    changeRowDraft(mailId, (before) => ({
      ...before,
      files: before.files.filter(({ name }) => name !== fileName),
    }));
  };

  const stopRowUpload = (mailId: MailId, upload: MailUpload) => {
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
    setRawBlocker({
      kind: "moved_on",
      mailId,
      agent: row?.agent ?? "",
      mailTitle: row?.detail?.title ?? row?.summary.title ?? "",
    });
  };

  const settle = (result: MailSendResult, staysOpen = false) => {
    if (result.state === "sent") {
      setRawBlocker(null);
      if (!staysOpen) onSent();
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
      setRawBlocker({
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

  const captureSendSnapshot = (): BundleSendSnapshot => captureBundleSendSnapshot(rows);

  const reportSnapshotDrift = (drift: BundleSnapshotDrift) => {
    if (drift.kind === "moved_on") {
      reportMovedOn(drift.mailId, drift.newest);
      return;
    }
    if (drift.kind === "joined") {
      setExpanded(drift.mailId, true);
      setRawBlocker({
        kind: "refused",
        mailId: drift.mailId,
        title: gt`Nothing was sent: "${{ mail: drift.title }}" joined this bundle`,
        description: gt`Review the new row before sending.`,
      });
      return;
    }
    if (drift.kind === "left") {
      setRawBlocker({
        kind: "refused",
        mailId: null,
        title: gt`Nothing was sent: this bundle changed`,
        description: gt`A mail left this bundle before sending. Review the remaining rows, then send again.`,
      });
      return;
    }
    setExpanded(drift.mailId, true);
    setRawBlocker({
      kind: "refused",
      mailId: drift.mailId,
      title: gt`Nothing was sent: "${{ mail: drift.title }}" changed`,
      description: gt`Review the updated row, then send again.`,
    });
  };

  const send = useStableCallback(
    async (
      text: string,
      mode: "normal" | "yes_all" = "normal",
      snapshot?: BundleSendSnapshot,
      offscreenSaved = true,
    ) => {
      if (!mountedRef.current) {
        toastManager.add({
          type: "info",
          title: gt`Nothing was sent`,
          description: offscreenSaved
            ? gt`You left "${{ bundle: bundle.title }}" before dictation finished. Your words were kept in the draft.`
            : gt`You left "${{ bundle: bundle.title }}" before dictation finished.`,
        });
        return;
      }
      if (!canReply || awayReason !== null || uploads.length > 0) return;
      if (snapshot !== undefined) {
        const drift = bundleSnapshotDrift(snapshot, rows);
        if (drift !== null) {
          reportSnapshotDrift(drift);
          return;
        }
      }
      if (!allLoaded || composerLimitRejectedRef.current) return;
      if (!settleRowComments()) return;
      const latestActions = readBundleRowActions(environmentId, bundle.id);
      const latestSources: ReadonlyArray<BundleRowReplySource> = rows.map((row) => {
        const mail = row.detail!;
        const stored = latestActions[mail.id];
        const mailSeq = newestMailSeq(mail.messages);
        return {
          mail,
          shownMessages: row.shownMessages,
          lastSeen: row.seen,
          draft: openMailReply(
            readMailDraft({ environmentId, mailId: mail.id }, mail),
            row.openQuestions,
          ),
          action:
            stored !== undefined && (stored.seq === null || stored.seq === mailSeq)
              ? stored.action
              : undefined,
          openQuestions: row.openQuestions,
        };
      });
      const plan = mode === "yes_all" ? bundleYesAllPlan(latestSources) : null;
      if (mode === "yes_all" && plan === null) return;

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
        setRawBlocker({
          kind: built.reason === "empty_row" ? "empty_row" : "invalid_row",
          mailId: built.mailId,
          mailTitle,
        });
        return;
      }

      setRawBlocker(null);
      const chipLabel =
        plan === null
          ? text.trim() || null
          : plan.mode === "all"
            ? gt`Yes to all ${{ count: plan.count }}`
            : gt`Yes to remaining ${{ count: plan.count }}`;
      const allStayOpen = built.entries.every(({ mail, reply }) =>
        isPolicyOnlyReply(mail.messages, reply),
      );
      settle(
        await sendMailBatch({
          environmentId,
          bundleId: bundle.id,
          entries: built.entries,
          label: chipLabel,
        }),
        allStayOpen,
      );
    },
  );

  const finish = useStableCallback(async (snapshot?: BundleSendSnapshot) => {
    if (!mountedRef.current || !canReply || awayReason !== null) return;
    if (snapshot !== undefined) {
      const drift = bundleSnapshotDrift(snapshot, rows);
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
    dismissBlocker: () => setRawBlocker(null),
    expandedMailIds,
    toggleExpanded,
    setExpanded,
    commentingMailIds,
    setCommenting,
    beginRowNoteEdit,
    endRowNoteEdit,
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
