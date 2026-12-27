import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailAgentName, mailQueue } from "@t3tools/client-runtime/state/mailbox";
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
  draftCarriesSharedText,
  offeredBundleRowActions,
  type OpenMailBundleSummary,
  splitBundleDraftTexts,
  stripSharedSuffix,
} from "@t3tools/client-runtime/state/mailBundle";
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
  MAIL_REPLY_MAX_FILES,
  type MailAnswer,
  type MailComment,
  type MailDetail,
  type MailFile,
  type MailId,
  mailIsMoney,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { useFocusEffect } from "@react-navigation/native";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react-native";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AppState } from "react-native";

import { useStableCallback } from "../../../lib/useStableCallback";
import { appAtomRegistry } from "../../../state/atom-registry";
import { useAtomCommand } from "../../../state/use-atom-command";
import { mailboxEnvironment } from "../mailboxState";
import { changeMailDraft, readMailDraft, resumeMailDraft, useLocalMailDrafts } from "../mailDraft";
import {
  finishMailBatch,
  isAnyMailSending,
  MAIL_SURFACE,
  type MailSendResult,
  sendMailBatch,
  unclearMessageIdsFor,
  useIsAnyMailSending,
} from "../mailSend";
import { mailKey } from "../mailStorage";
import type { LocalMailUploadFile } from "../mailUpload";
import {
  addMailFiles,
  isAnyMailUploading,
  type MailUpload,
  releaseMailUploadFiles,
  stopMailUpload,
  useMailPreparingByMail,
  useMailUploadsByMail,
} from "../mailUploads";
import { useMailboxAway } from "../useMailboxAway";
import { type MailReplyNotice, readMailTurn } from "../useMailReply";
import {
  readBundleRowActions,
  setBundleRowAction,
  type StoredBundleRowAction,
  useBundleRowActions,
} from "./bundleRowActions";
import {
  bundleNoticeKey,
  clearDeliveredUnclearNotices,
  clearKeyedBundleNotice,
  hasUnclearNoticeFor,
  isUnclearNoticeDelivered,
  pushBundleNotice,
  setKeyedBundleNotice,
} from "./MailBundleNotice";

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
  readonly seq: number;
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

const signingDrafts = (sources: ReadonlyArray<BundleRowReplySource>) =>
  sources.map(({ mail, draft, action }) => ({ id: mail.id, draft, action }));

export interface BundleRowBridge {
  readonly settleBeforeSend: () => boolean;
  readonly hasPendingComment: () => boolean;
  readonly openTextComment: (commentId: string) => void;
  readonly openCardComment: (comment: MailComment) => boolean;
}

export interface BundleRowActions {
  readonly toggleExpanded: (mailId: MailId) => void;
  readonly setCommenting: (mailId: MailId, open: boolean) => void;
  readonly setRowNote: (mailId: MailId, note: string) => void;
  readonly changeRowDraft: (mailId: MailId, update: (reply: MailReply) => MailReply) => boolean;
  readonly setRowAnswer: (mailId: MailId, questionId: string, answer: MailAnswer | null) => void;
  readonly toggleRowCombined: (mailId: MailId, answers: MailReply["answers"]) => void;
  readonly setRowAction: (mailId: MailId, action: MailReply["action"] | undefined) => void;
  readonly addRowFiles: (
    mailId: MailId,
    filesToAdd: ReadonlyArray<LocalMailUploadFile>,
    pickerError?: string | null,
  ) => void;
  readonly setNoticeError: (message: string) => void;
  readonly showRowWaiting: (mailId: MailId) => void;
  readonly refreshMail: (mailId: MailId) => void;
  readonly registerRowBridge: (mailId: MailId, bridge: BundleRowBridge | null) => void;
  readonly syncPendingRowComment: () => void;
  readonly consumePendingRowComment: (mailId: MailId) => MailComment | null;
}

type MailDetailResult = Atom.Type<ReturnType<typeof mailboxEnvironment.mail>>;

const LARGE_BUNDLE_BATCH_THRESHOLD = 8;
const LARGE_BUNDLE_BATCH_MS = 32;
const EMPTY_UPLOADS: ReadonlyArray<MailUpload> = [];

const EMPTY_MAILS_ATOM = Atom.make<ReadonlyArray<MailDetailResult>>([]).pipe(
  Atom.withLabel("mobile-mailbox:bundle-mails:empty"),
);

const bundleMailsAtom = Atom.family((key: string) => {
  const [environmentId, mailIds] = JSON.parse(key) as [EnvironmentId, ReadonlyArray<MailId>];
  const atoms = mailIds.map((mailId) =>
    mailboxEnvironment.mail({ environmentId, input: { mailId } }),
  );
  return Atom.make((get) => atoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`mobile-mailbox:bundle-mails:${key}`),
  );
});

function useBundleDetailResults(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<ReadonlyArray<MailDetailResult>>,
  batchWhileLoading: boolean,
): ReadonlyArray<MailDetailResult> {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!batchWhileLoading) return registry.subscribe(atom, onStoreChange);
      let timer: ReturnType<typeof setTimeout> | null = null;
      let settledOnce = registry
        .get(atom)
        .every((result) => AsyncResult.isSuccess(result) || !result.waiting);
      const flush = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        onStoreChange();
      };
      const unsubscribe = registry.subscribe(atom, () => {
        const current = registry.get(atom);
        const allSettled = current.every(
          (result) => AsyncResult.isSuccess(result) || !result.waiting,
        );
        if (settledOnce || allSettled) {
          settledOnce = true;
          flush();
          return;
        }
        if (timer === null) {
          timer = setTimeout(flush, LARGE_BUNDLE_BATCH_MS);
        }
      });
      return () => {
        if (timer !== null) clearTimeout(timer);
        unsubscribe();
      };
    },
    [atom, batchWhileLoading, registry],
  );
  const getSnapshot = useCallback(() => registry.get(atom), [atom, registry]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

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
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
  evenIfPutOff: ReadonlySet<MailId> = new Set(),
) {
  const view = Option.getOrNull(
    AsyncResult.value(registry.get(mailboxEnvironment.mailbox(environmentId))),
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

export function notifyUnsavedBundleWords({
  title,
  text,
  copyLabel,
}: {
  readonly title: string;
  readonly text: string;
  readonly copyLabel: string;
}): void {
  pushBundleNotice({
    tone: "warning",
    title,
    description: text,
    copyText: text,
    copyLabel,
  });
}

export type MailBundleControl = ReturnType<typeof useMailBundle>;

export function useMailBundle(
  environmentId: EnvironmentId,
  bundle: OpenMailBundleSummary,
  {
    onSent,
    onScrollToRow,
    onScrollToQuestion,
  }: {
    readonly onSent: () => void;
    readonly onScrollToRow?: (mailId: MailId) => void;
    readonly onScrollToQuestion?: (mailId: MailId, questionId: string) => void;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const noticeKey = bundleNoticeKey(environmentId, bundle.id);
  const mailIds = bundle.mails.map(({ id }) => id);
  const mailIdsKey = JSON.stringify([environmentId, mailIds]);
  const detailResults = useBundleDetailResults(
    registry,
    mailIds.length === 0 ? EMPTY_MAILS_ATOM : bundleMailsAtom(mailIdsKey),
    mailIds.length > LARGE_BUNDLE_BATCH_THRESHOLD,
  );
  const localDrafts = useLocalMailDrafts();
  const storedRowActions = useBundleRowActions(environmentId, bundle.id);
  const uploadsByMail = useMailUploadsByMail();
  const preparingByMail = useMailPreparingByMail();
  const sending = useIsAnyMailSending(environmentId, mailIds);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(environmentId));
  const awayReason = useMailboxAway(environmentId)?.says ?? null;

  const [shownSeqByMail, setShownSeqByMail] = useState<Readonly<Record<string, number>>>({});
  const [rawBlockerState, setRawBlockerState] = useState<{
    readonly seq: number;
    readonly blocker: RawBundleBlocker | null;
  }>({ seq: 0, blocker: null });
  const rawBlocker = rawBlockerState.blocker;
  const blockerSeq = rawBlockerState.seq;
  const showBlocker = (next: RawBundleBlocker) => {
    setRawBlockerState((before) => ({ seq: before.seq + 1, blocker: next }));
  };
  const clearBlocker = () => {
    setRawBlockerState((before) =>
      before.blocker === null ? before : { ...before, blocker: null },
    );
  };
  const [notice, setNotice] = useState<MailReplyNotice | null>(null);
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
  const loadedMailIdsRef = useRef<ReadonlySet<MailId>>(new Set());
  const syncedMailIdsRef = useRef<Set<MailId>>(new Set());
  const composerLimitRejectedRef = useRef(false);
  const rowBridgesRef = useRef<Map<MailId, BundleRowBridge>>(new Map());
  const mountedRef = useRef(true);

  const notifyCollapsedOnUnmount = useStableCallback(() => {
    const remaining = openBundleMailsOf(environmentId, bundle.id, registry);
    if (remaining.length === 1) {
      const onlyId = remaining[0]!.id;
      const stored = readBundleRowActions(environmentId, bundle.id)[onlyId];
      if (stored !== undefined) {
        setBundleRowAction(environmentId, bundle.id, onlyId, undefined);
        pushBundleNotice({
          tone: "default",
          title: gt`"${{ action: stored.action.label }}" wasn't kept`,
          description: gt`Only one mail is left in this bundle. Tap the button on this mail to send it.`,
        });
      }
    }
    const unsaved = composerTextRef.current;
    if (
      unsaved !== "" &&
      remaining.some(({ id }) => !syncedMailIdsRef.current.has(id)) &&
      !isAnyMailSending(environmentId, mailIds)
    ) {
      notifyUnsavedBundleWords({
        title: gt`Couldn't keep shared reply`,
        text: unsaved,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount state and notifies if a bundle collapse drops a picked action or unsaved shared words
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      notifyCollapsedOnUnmount();
    };
  }, [notifyCollapsedOnUnmount]);

  const restoredKey = mailIds
    .filter((mailId) => localDrafts[mailKey({ environmentId, mailId })]?.restored === true)
    .join(",");
  const resumeAll = useStableCallback(() => {
    for (const mailId of mailIds) resumeMailDraft({ environmentId, mailId });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes locally stored per-mail drafts once the bundle opens, mails join, or disk drafts hydrate
  useEffect(resumeAll, [mailIdsKey, restoredKey, resumeAll]);

  useTellBundleMailsOpen(environmentId, mailIds, canReply);

  const details = bundle.mails.map((_, index) => {
    const result = detailResults[index];
    return result === undefined ? null : AsyncResult.getOrElse(result, () => null);
  });

  const allLoaded = details.every((detail) => detail !== null);
  const isRefreshing = detailResults.some((result) => result !== undefined && result.waiting);

  const builtRows = bundle.mails.map((summary, index) => {
    const result = detailResults[index];
    const detail = details[index] ?? null;
    const key = mailKey({ environmentId, mailId: summary.id });
    const uploads = uploadsByMail[key] ?? EMPTY_UPLOADS;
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
      isMailReplyEmpty(draft) &&
        !hasLiveAction &&
        uploads.length === 0 &&
        (preparingByMail[key] ?? 0) === 0,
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
  if (hasUnclearNoticeFor(environmentId, mailIds)) {
    const loadedDetails = rows.flatMap((row) => (row.detail === null ? [] : [row.detail]));
    if (isUnclearNoticeDelivered(environmentId, loadedDetails)) {
      queueMicrotask(() => clearDeliveredUnclearNotices(environmentId, loadedDetails));
    }
  }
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
      setRawBlockerState((before) => {
        const existing = before.blocker?.kind === "action_lost" ? before.blocker.items : [];
        const seenIds = new Set(existing.map((item) => item.mailId));
        const additions = lost.filter((item) => !seenIds.has(item.mailId));
        if (additions.length === 0) return before;
        return {
          seq: before.seq + 1,
          blocker: {
            kind: "action_lost",
            items: [...existing, ...additions],
          },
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
    loadedMailIdsRef.current = new Set(
      rows.filter((row) => row.detail !== null).map((row) => row.summary.id),
    );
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
          seq: blockerSeq,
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
        seq: blockerSeq,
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
        seq: blockerSeq,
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
        seq: blockerSeq,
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
        seq: blockerSeq,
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
        seq: blockerSeq,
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
    return { seq: blockerSeq, ...rawBlocker, mailIds: mailIdsForBlocker };
  })();

  const preparingCount = rows.reduce(
    (sum, row) => sum + (preparingByMail[mailKey({ environmentId, mailId: row.summary.id })] ?? 0),
    0,
  );
  const uploading = uploads.length > 0 || preparingCount > 0;
  const isAllEmpty =
    rows.every((row) => isMailReplyEmpty(row.draft) && row.action === undefined) && !uploading;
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

  const refreshAll = () => {
    registry.refresh(mailboxEnvironment.mailbox(environmentId));
    for (const mailId of mailIds) refreshMail(mailId);
  };

  const setComposerText = (text: string): "ok" | "too_long" | "not_kept" => {
    if (!hasLoadedOnce || !canReply || isAnyMailSending(environmentId, mailIds)) return "not_kept";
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
      return "not_kept";
    }
    for (const mailId of written.writtenIds) syncedMailIdsRef.current.add(mailId);
    composerTextRef.current = text;
    setComposerTextState(text);
    composerLimitRejectedRef.current = false;
    setComposerLimitError(null);
    setRowNoteLimitErrors({});
    if (rawBlocker?.kind === "empty_row" || rawBlocker?.kind === "missing_shared") {
      clearBlocker();
    }
    return "ok";
  };

  const readDictationSnapshot = () => ({
    loadedMailIds: loadedMailIdsRef.current,
    sharedText: composerTextRef.current,
  });

  const noteOffscreenSharedText = (nextShared: string) => {
    composerTextRef.current = nextShared;
  };

  const clearBlockerForMail = (mailId: MailId) => {
    setRawBlockerState((before) => {
      if (before.blocker === null) return before;
      if (before.blocker.kind === "action_lost") {
        const remaining = before.blocker.items.filter((item) => item.mailId !== mailId);
        return remaining.length === 0
          ? { ...before, blocker: null }
          : { ...before, blocker: { kind: "action_lost", items: remaining } };
      }
      if (before.blocker.mailId === mailId || before.blocker.kind === "empty_row") {
        return { ...before, blocker: null };
      }
      return before;
    });
  };

  const changeRowDraft = (mailId: MailId, update: (reply: MailReply) => MailReply): boolean => {
    if (isAnyMailSending(environmentId, mailIds)) return false;
    const changed = changeMailDraft({ environmentId, mailId }, update);
    clearBlockerForMail(mailId);
    return changed;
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
      isAnyMailSending(environmentId, mailIds)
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

  const removeRowFile = (mailId: MailId, fileName: string) => {
    changeRowDraft(mailId, (before) => ({
      ...before,
      files: before.files.filter(({ name }) => name !== fileName),
    }));
  };

  const addRowFiles = (
    mailId: MailId,
    filesToAdd: ReadonlyArray<LocalMailUploadFile>,
    pickerError?: string | null,
  ) => {
    if (
      !mountedRef.current ||
      !canReply ||
      sending ||
      isAnyMailSending(environmentId, mailIds) ||
      filesToAdd.length === 0
    ) {
      releaseMailUploadFiles(filesToAdd);
      if (mountedRef.current && pickerError) setNotice({ tone: "danger", message: pickerError });
      return;
    }
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (row?.detail == null || !row.usersTurn) {
      releaseMailUploadFiles(filesToAdd);
      if (pickerError) setNotice({ tone: "danger", message: pickerError });
      return;
    }
    const latestFiles = readMailDraft({ environmentId, mailId }, row.detail).files;
    if (latestFiles.length + row.uploads.length + filesToAdd.length > MAIL_REPLY_MAX_FILES) {
      releaseMailUploadFiles(filesToAdd);
      setNotice({
        tone: "danger",
        message: gt`${{ count: MAIL_REPLY_MAX_FILES }} files is the most for one message. Send it in two.`,
      });
      return;
    }
    setNotice(pickerError ? { tone: "danger", message: pickerError } : null);
    clearBlockerForMail(mailId);
    addMailFiles({ environmentId, mailId }, row.detail.messages, filesToAdd, (file, error) => {
      const detail = errorDisplayMessage(error, m);
      pushBundleNotice({
        tone: "danger",
        title: gt`"${{ name: file.name }}" couldn't be attached`,
        ...(detail ? { description: detail } : {}),
      });
    });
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
    if (comment.on.what === "question") {
      if (onScrollToQuestion !== undefined) onScrollToQuestion(mailId, comment.on.question);
      else onScrollToRow?.(mailId);
      return;
    }
    onScrollToRow?.(mailId);
    const bridge = rowBridgesRef.current.get(mailId);
    if (bridge?.openCardComment(comment)) return;
    if (comment.on.what === "text") {
      if (expandedMailIds.has(mailId) && bridge !== undefined) {
        bridge.openTextComment(comment.id);
        return;
      }
      setExpanded(mailId, true);
      setPendingRowComment({ mailId, comment });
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
      clearBlocker();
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
    showBlocker({
      kind: "moved_on",
      mailId,
      agent: row?.agent ?? "",
      mailTitle: row?.detail?.title ?? row?.summary.title ?? "",
    });
  };

  const settle = (result: MailSendResult, staysOpen = false) => {
    if (result.state === "sent") {
      clearBlocker();
      clearKeyedBundleNotice(noticeKey);
      if (!staysOpen) {
        composerTextRef.current = "";
        setComposerTextState("");
        onSent();
      }
      return;
    }
    if (result.state === "moved_on") {
      clearKeyedBundleNotice(noticeKey);
      reportMovedOn(result.mailId ?? null, result.newest);
      return;
    }
    if (result.state === "unclear") {
      setKeyedBundleNotice(noticeKey, {
        tone: "warning",
        title: gt`Lost the connection while sending`,
        description:
          result.what === "done"
            ? gt`These mails may be closed already.`
            : gt`Your reply may have gone already. If it's still in the composer, send it again: it won't go twice.`,
        unclearTrack: {
          environmentId,
          mailIds,
          ...(result.what === "reply"
            ? { messageIds: unclearMessageIdsFor(environmentId, mailIds, bundle.id) }
            : {}),
        },
      });
      return;
    }
    if (result.state === "refused") {
      clearKeyedBundleNotice(noticeKey);
      const mailId = result.mailId ?? null;
      const row = rowInfoOf(mailId);
      if (mailId !== null) refreshMail(mailId);
      const mailTitle = row?.detail?.title ?? row?.summary.title;
      showBlocker({
        kind: "refused",
        mailId,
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
      showBlocker({
        kind: "refused",
        mailId: drift.mailId,
        title: gt`Nothing was sent: "${{ mail: drift.title }}" joined this bundle`,
        description: gt`Review the new row before sending.`,
      });
      return;
    }
    if (drift.kind === "left") {
      showBlocker({
        kind: "refused",
        mailId: null,
        title: gt`Nothing was sent: this bundle changed`,
        description: gt`A mail left this bundle before sending. Review the remaining rows, then send again.`,
      });
      return;
    }
    setExpanded(drift.mailId, true);
    showBlocker({
      kind: "refused",
      mailId: drift.mailId,
      title: gt`Nothing was sent: "${{ mail: drift.title }}" changed`,
      description: gt`Review the updated row, then send again.`,
    });
  };

  const [failed, setFailed] = useState<{
    readonly message: string;
    readonly mode: "normal" | "yes_all";
    readonly snapshot: BundleSendSnapshot;
    readonly drafts: ReturnType<typeof signingDrafts>;
    readonly text: string;
  } | null>(null);
  if (
    failed &&
    (uploading ||
      failed.text !== composerText ||
      bundleSnapshotDrift(failed.snapshot, rows) !== null ||
      !Equal.equals(failed.drafts, signingDrafts(sources)))
  ) {
    setFailed(null);
  }

  const send = useStableCallback(
    async (
      text?: string,
      mode: "normal" | "yes_all" = "normal",
      snapshot?: BundleSendSnapshot,
      retry?: { readonly drafts: ReturnType<typeof signingDrafts>; readonly unsigned: boolean },
    ) => {
      const effectiveText = text ?? composerTextRef.current;
      if (
        !mountedRef.current ||
        !canReply ||
        awayReason !== null ||
        isAnyMailUploading(environmentId, mailIds)
      ) {
        return;
      }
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
        return {
          mail,
          shownMessages: row.shownMessages,
          lastSeen: row.seen,
          draft: openMailReply(
            readMailDraft({ environmentId, mailId: mail.id }, mail),
            row.openQuestions,
          ),
          action:
            stored !== undefined &&
            !isWaitingUndoReopen(stored, mail, row.summary.revision) &&
            stored.seq === newestAgentSeq(mail.messages)
              ? stored.action
              : undefined,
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

      const sharedOnScreen = effectiveText !== "" ? effectiveText : composerTextRef.current;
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
          showBlocker({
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
        showBlocker({
          kind: built.reason === "empty_row" ? "empty_row" : "invalid_row",
          mailId: built.mailId,
          mailTitle,
        });
        return;
      }

      clearBlocker();
      const chipLabel =
        plan === null
          ? effectiveText.trim() || null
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
        entries: built.entries,
        label: chipLabel,
        sendUnsigned: retry?.unsigned ?? false,
        requireSigned: retry !== undefined && !retry.unsigned,
      });
      if (result.state === "signing_failed") {
        const message = typeof result.message === "string" ? result.message : m(result.message);
        if (!mountedRef.current) {
          pushBundleNotice({
            tone: "danger",
            title: gt`Nothing was sent`,
            description: message,
          });
          return;
        }
        setFailed({
          message,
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

  const finish = useStableCallback(async (snapshot?: BundleSendSnapshot) => {
    if (
      !mountedRef.current ||
      !canReply ||
      awayReason !== null ||
      isAnyMailUploading(environmentId, mailIds)
    ) {
      return;
    }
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
    clearBlocker();
    settle(
      await finishMailBatch({
        environmentId,
        bundleId: bundle.id,
        mails: rows.map((row) => ({ mailId: row.summary.id, lastSeen: row.seen })),
      }),
    );
  });

  const stableToggleExpanded = useStableCallback(toggleExpanded);
  const stableSetCommenting = useStableCallback(setCommenting);
  const stableSetRowNote = useStableCallback(setRowNote);
  const stableChangeRowDraft = useStableCallback(changeRowDraft);
  const stableSetRowAnswer = useStableCallback(setRowAnswer);
  const stableToggleRowCombined = useStableCallback(toggleRowCombined);
  const stableSetRowAction = useStableCallback(setRowAction);
  const stableAddRowFiles = useStableCallback(addRowFiles);
  const stableSetNoticeError = useStableCallback((message: string) =>
    setNotice({ tone: "danger", message }),
  );
  const stableShowRowWaiting = useStableCallback(showRowWaiting);
  const stableRefreshMail = useStableCallback(refreshMail);
  const stableRegisterRowBridge = useStableCallback(registerRowBridge);
  const stableSyncPendingRowComment = useStableCallback(syncPendingRowComment);
  const stableConsumePendingRowComment = useStableCallback(consumePendingRowComment);

  const rowActions = useMemo<BundleRowActions>(
    () => ({
      toggleExpanded: stableToggleExpanded,
      setCommenting: stableSetCommenting,
      setRowNote: stableSetRowNote,
      changeRowDraft: stableChangeRowDraft,
      setRowAnswer: stableSetRowAnswer,
      toggleRowCombined: stableToggleRowCombined,
      setRowAction: stableSetRowAction,
      addRowFiles: stableAddRowFiles,
      setNoticeError: stableSetNoticeError,
      showRowWaiting: stableShowRowWaiting,
      refreshMail: stableRefreshMail,
      registerRowBridge: stableRegisterRowBridge,
      syncPendingRowComment: stableSyncPendingRowComment,
      consumePendingRowComment: stableConsumePendingRowComment,
    }),
    [
      stableAddRowFiles,
      stableChangeRowDraft,
      stableConsumePendingRowComment,
      stableRefreshMail,
      stableRegisterRowBridge,
      stableSetCommenting,
      stableSetNoticeError,
      stableSetRowAction,
      stableSetRowAnswer,
      stableSetRowNote,
      stableShowRowWaiting,
      stableSyncPendingRowComment,
      stableToggleExpanded,
      stableToggleRowCombined,
    ],
  );

  return {
    environmentId,
    bundle,
    signing: {
      error: failed?.message,
      retry: (unsigned: boolean) => {
        if (failed) {
          void send(composerText, failed.mode, failed.snapshot, {
            drafts: failed.drafts,
            unsigned,
          });
        }
      },
      dismiss: () => setFailed(null),
    },
    rows,
    rowActions,
    allLoaded,
    isRefreshing,
    hasLoadedOnce,
    canReply,
    sending,
    awayReason,
    notice,
    dismissNotice: () => setNotice(null),
    setNoticeError: (message: string) => setNotice({ tone: "danger", message }),
    composerText,
    composerLimitError,
    setComposerText,
    readDictationSnapshot,
    noteOffscreenSharedText,
    yesAllPlan,
    takesDone,
    isAllEmpty,
    totalQuestions,
    answeredQuestions,
    comments,
    files,
    uploads,
    preparingCount,
    uploading,
    blocker,
    dismissBlocker: clearBlocker,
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
    refreshAll,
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
  const activeRef = useRef(false);
  const mailIdsKey = JSON.stringify(mailIds);

  const syncOpened = useStableCallback(() => {
    if (!canTell || !activeRef.current) return;
    const current = new Set(mailIds);
    for (const mailId of Array.from(reportedRef.current)) {
      if (current.has(mailId)) continue;
      reportedRef.current.delete(mailId);
      void left({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
    }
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the mailbox when mails join or leave the focused bundle
  useEffect(syncOpened, [canTell, mailIdsKey, syncOpened]);

  useFocusEffect(
    useCallback(() => {
      if (!canTell) return;
      activeRef.current = AppState.currentState === "active";
      syncOpened();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") {
          activeRef.current = true;
          syncOpened();
        } else {
          activeRef.current = false;
          sendLeftAll();
        }
      });
      return () => {
        subscription.remove();
        activeRef.current = false;
        sendLeftAll();
      };
    }, [canTell, sendLeftAll, syncOpened]),
  );
}
