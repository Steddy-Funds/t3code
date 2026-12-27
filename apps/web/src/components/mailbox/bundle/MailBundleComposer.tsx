import { MailSigningBanner } from "../MailSigningBanner";
import { useAtomValue } from "@effect/atom-react";
import { mailCommentPlace } from "@t3tools/client-runtime/mail-pins";
import type { MailIcons } from "@t3tools/client-runtime/state/mailbox";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import { picksTooFew } from "@t3tools/client-runtime/state/mailQuestions";
import { type ComposerAction, MAIL_REPLY_MAX_CHARS, type MailId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import { ArrowUpIcon, FileIcon, MapPinIcon, PaperclipIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { composerSubmissionIntentForKey } from "~/composer-logic";
import { useClientSettings } from "~/hooks/useSettings";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { formatBytes } from "~/lib/formatBytes";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { mailboxEnvironment } from "~/state/mailbox";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { readerClock } from "~/timestampFormat";

import { ComposerActionRow } from "../../chat/ComposerActionRow";
import { ComposerBanner } from "../../chat/ComposerBanner";
import { composerFloatingLayerProps } from "../../chat/composerEventScope";
import { composerMainSurfaceClassName, ComposerSurface } from "../../chat/ComposerSurface";
import { Button } from "../../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuTrigger,
} from "../../ui/menu";
import { Spinner } from "../../ui/spinner";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { toastUnsavedWords } from "../mailDictation";
import { MailIcon } from "../MailIcon";
import { bundleVoiceOwnerKey } from "@t3tools/client-runtime/state/mailBundle";
import { useMailVoice } from "../MailVoice";
import {
  type BundleCommentEntry,
  type BundleFileEntry,
  isBundleMailTheirs,
  type MailBundleControl,
  openBundleMailsOf,
  writeLoadedBundleSharedText,
} from "./useMailBundle";

const SHOWN_COMMENTS_AT_FIRST = 2;

export function MailBundleComposer({
  control,
  icons,
}: {
  readonly control: MailBundleControl;
  readonly icons: MailIcons;
}) {
  const gt = useGT();
  const router = useRouter();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const attachTargetMailIdRef = useRef<MailId | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();

  const {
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
    yesAllPlan,
    files,
    uploads,
  } = control;
  const lastOffscreenSaveOkRef = useRef(true);
  const dictationSnapshotRef = useRef<{
    readonly loadedMailIds: ReadonlySet<MailId>;
    readonly sharedText: string;
  }>({ loadedMailIds: new Set(), sharedText: "" });
  const locked = sending || !canReply;
  const editorLocked = locked || !hasLoadedOnce;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- snapshots loaded rows and shared composer text for off-screen dictation writes
  useLayoutEffect(() => {
    dictationSnapshotRef.current = {
      loadedMailIds: new Set(
        rows.filter((row) => row.detail !== null).map((row) => row.summary.id),
      ),
      sharedText: composerText,
    };
  }, [rows, composerText]);

  const loadedOpenBundleRows = (
    openMails: ReturnType<typeof openBundleMailsOf>,
    allowedMailIds: ReadonlySet<MailId>,
  ) =>
    openMails.flatMap((mail) => {
      if (!allowedMailIds.has(mail.id)) return [];
      const atom = mailboxEnvironment.mail({ environmentId, input: { mailId: mail.id } });
      const cacheAtom = atom.initialValueTarget ?? atom;
      const detail = appAtomRegistry.getNodes().has(cacheAtom)
        ? Option.getOrNull(AsyncResult.value(appAtomRegistry.get(atom)))
        : null;
      return detail !== null && isBundleMailTheirs(detail) ? [{ mailId: mail.id, detail }] : [];
    });

  const bundleOwnerKey = bundleVoiceOwnerKey(environmentId, bundle.id);
  const speech = useTextFieldSpeech({
    environmentId,
    ownerKey: hasLoadedOnce ? bundleOwnerKey : `${bundleOwnerKey}:loading`,
    group: bundleOwnerKey,
    label: bundle.title,
    text: composerText,
    textareaRef,
    onTextChange: (words) => {
      const outcome = control.setComposerText(words);
      if (outcome === "ok") return;
      toastUnsavedWords({
        title:
          outcome === "too_long"
            ? gt`Couldn't save dictated reply: too long for one message`
            : gt`Couldn't save dictated reply`,
        text: words,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      });
      return false;
    },
    disabled: editorLocked,
    persistentDraft: {
      readStoredText: () => dictationSnapshotRef.current.sharedText,
      commitStoredText: (text) => {
        const { loadedMailIds, sharedText } = dictationSnapshotRef.current;
        const openMails = openBundleMailsOf(environmentId, bundle.id, loadedMailIds);
        const written = writeLoadedBundleSharedText({
          environmentId,
          previousShared: sharedText,
          nextShared: text,
          rows: loadedOpenBundleRows(openMails, loadedMailIds),
        });
        lastOffscreenSaveOkRef.current = written.ok;
        if (written.ok) {
          dictationSnapshotRef.current = { loadedMailIds, sharedText: text };
          const writtenIds = new Set(written.writtenIds);
          if (text !== "" && openMails.some(({ id }) => !writtenIds.has(id))) {
            toastUnsavedWords({
              title: gt`Couldn't keep shared reply`,
              text,
              copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
            });
          }
          return;
        }
        toastUnsavedWords({
          title:
            written.reason === "too_long"
              ? gt`Couldn't save dictated reply: too long for one message`
              : gt`Couldn't save dictated reply`,
          text,
          copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
        });
      },
      open: () => {
        const openMails = openBundleMailsOf(environmentId, bundle.id);
        const target = openMails[0]?.id ?? bundle.leadMailId;
        void router.navigate({ to: "/mailbox/$mailId", params: { mailId: target } });
      },
    },
  });

  const yesAllAction: ComposerAction | null =
    yesAllPlan === null
      ? null
      : {
          id: "t3-bundle-yes-all",
          label:
            yesAllPlan.mode === "all"
              ? gt`Yes to all ${{ count: yesAllPlan.count }}`
              : gt`Yes to remaining ${{ count: yesAllPlan.count }}`,
        };
  const doneAction: ComposerAction = {
    id: "t3-bundle-done",
    label: gt({ context: "closes a mail" })`Done`,
  };
  const takesDone = control.takesDone && !speech.blocksSubmission;
  const actions: ReadonlyArray<ComposerAction> = [
    ...(yesAllAction === null ? [] : [yesAllAction]),
    ...(takesDone ? [doneAction] : []),
  ];

  const editLocked = locked || speech.sendPending;
  const composerFrozen = editorLocked || speech.sendPending;

  const handleAction = (action: ComposerAction) => {
    if (editLocked) return;
    if (action === doneAction) {
      const snapshot = control.captureSendSnapshot();
      speech.submitAfterDictation(() => void control.finish(snapshot), {
        shouldWithdraw: control.checkOutsideDraftChange,
      });
      return;
    }
    if (action === yesAllAction) {
      if (!control.settleRowComments()) return;
      const snapshot = control.captureSendSnapshot();
      speech.submitAfterDictation(
        (said, spoken) =>
          void control.send(said, "yes_all", snapshot, lastOffscreenSaveOkRef.current, spoken),
        { shouldWithdraw: control.checkOutsideDraftChange },
      );
    }
  };

  const submit = () => {
    if (editLocked || !control.settleRowComments()) return;
    const snapshot = control.captureSendSnapshot();
    speech.submitAfterDictation(
      (said, spoken) =>
        void control.send(said, "normal", snapshot, lastOffscreenSaveOkRef.current, spoken),
      { shouldWithdraw: control.checkOutsideDraftChange },
    );
  };

  const actionsDisabledReason = canReply
    ? (awayReason ??
      (!allLoaded
        ? gt`Loading`
        : sending || speech.sendPending
          ? gt`Sending`
          : uploads.length > 0
            ? gt`Files are still uploading`
            : null))
    : gt`This connection can read mail, not answer it`;

  const busySending = sending || speech.sendPending;
  const submitDisabled =
    editLocked ||
    awayReason !== null ||
    speech.preparing ||
    uploads.length > 0 ||
    !allLoaded ||
    (control.isAllEmpty && !speech.blocksSubmission && !control.hasPendingRowComment);

  const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const intent = composerSubmissionIntentForKey({
      event: event.nativeEvent,
      keybindings,
      context: {},
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: false,
      sendShortcut,
      prompt: composerText,
    });
    if (intent !== "foreground") return;
    event.preventDefault();
    if (!submitDisabled) submit();
  };

  const questionCount = <BundleQuestionCount control={control} />;

  return (
    <div className="flex flex-col gap-2">
      <ComposerActionRow
        actions={actions}
        clock={readerClock(timestampFormat)}
        onAction={handleAction}
        disabledReason={actionsDisabledReason}
      />
      {control.comments.length > 0 ? null : questionCount}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <MailSigningBanner
            environmentId={control.environmentId}
            mails={control.rows.flatMap(({ detail }) => (detail ? [detail] : []))}
            signing={control.signing}
          />
          <BundleCommentStrip control={control}>{questionCount}</BundleCommentStrip>
          <div className={composerMainSurfaceClassName()}>
            <form
              tabIndex={-1}
              className="relative z-10 flex flex-col outline-none"
              onSubmit={(event) => {
                event.preventDefault();
                if (!submitDisabled) submit();
              }}
            >
              {files.length + uploads.length > 0 ? (
                <ul className="flex flex-wrap gap-2 px-3 pt-3" aria-label={gt`Attached files`}>
                  {files.map((entry) => (
                    <BundleReplyFileTile
                      key={`${entry.mailId}:${entry.file.name}`}
                      environmentId={environmentId}
                      entry={entry}
                      onRemove={
                        editLocked
                          ? null
                          : () => control.removeRowFile(entry.mailId, entry.file.name)
                      }
                    />
                  ))}
                  {uploads.map((entry) => (
                    <BundleFileTile
                      key={`${entry.mailId}:${entry.upload.id}`}
                      name={entry.upload.file.name}
                      agent={entry.agent}
                      onRemove={
                        editLocked ? null : () => control.stopRowUpload(entry.mailId, entry.upload)
                      }
                    >
                      <span className="text-2xs tabular-nums text-muted-foreground">
                        {gt`${{ percent: Math.round(entry.upload.part * 100) }}%`}
                      </span>
                    </BundleFileTile>
                  ))}
                </ul>
              ) : null}
              <TextFieldDictationCover speech={speech}>
                <textarea
                  ref={textareaRef}
                  data-mail-composer=""
                  data-workspace-focus-default=""
                  dir={markdownProseDirection(composerText)}
                  rows={2}
                  maxLength={MAIL_REPLY_MAX_CHARS}
                  className="field-sizing-content max-h-64 min-h-[2lh] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-base text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground/70 disabled:opacity-64 sm:text-sm"
                  aria-label={gt`Reply to all ${{ count: rows.length }}`}
                  placeholder={
                    canReply
                      ? gt`Reply to all ${{ count: rows.length }}…`
                      : gt`This connection can read mail, not answer it`
                  }
                  value={composerText}
                  disabled={composerFrozen}
                  readOnly={speech.freezesEditor}
                  onChange={(event) => {
                    if (!composerFrozen) control.setComposerText(event.target.value);
                  }}
                  onKeyDown={sendOnEnter}
                />
              </TextFieldDictationCover>
              {composerLimitError !== null ? (
                <p role="alert" className="px-3.5 pb-1 text-2xs text-destructive-foreground">
                  {composerLimitError}
                </p>
              ) : null}
              <input
                ref={pickerRef}
                type="file"
                multiple
                className="hidden"
                onChange={(event) => {
                  const picked = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  const target = attachTargetMailIdRef.current;
                  attachTargetMailIdRef.current = null;
                  if (target !== null) control.addRowFiles(target, picked);
                }}
              />
              <div className="flex flex-wrap items-center gap-2 px-2.5 pb-2.5">
                <span className="mr-auto">
                  {composerFrozen ? null : (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={gt`Attach file to a row`}
                          />
                        }
                      >
                        <PaperclipIcon className="translate-y-px" />
                      </MenuTrigger>
                      <MenuPopup align="start" side="top" {...composerFloatingLayerProps}>
                        <MenuGroup>
                          <MenuGroupLabel>{gt`Attach file to…`}</MenuGroupLabel>
                          {rows.map((row) => {
                            const rowIcon =
                              row.detail?.icon ??
                              (row.summary.iconId === undefined ? null : icons[row.summary.iconId]);
                            return (
                              <MenuItem
                                key={row.summary.id}
                                disabled={row.detail === null || !row.usersTurn}
                                onClick={() => {
                                  attachTargetMailIdRef.current = row.summary.id;
                                  pickerRef.current?.click();
                                }}
                              >
                                <MailIcon icon={rowIcon} origin={row.summary.origin} />
                                <MenuItemLabel>{row.agent}</MenuItemLabel>
                                <MenuItemDetail>{gt`Row ${{ row: row.index + 1 }}`}</MenuItemDetail>
                              </MenuItem>
                            );
                          })}
                        </MenuGroup>
                      </MenuPopup>
                    </Menu>
                  )}
                </span>
                <TextFieldSpeechControls speech={speech} disabled={composerFrozen} />
                <button
                  type="submit"
                  className="flex size-8 items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:shadow-none active:inset-shadow-control-pressed disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none"
                  disabled={submitDisabled}
                  aria-label={
                    busySending ? gt`Sending` : gt({ context: "verb, sends the reply" })`Send`
                  }
                >
                  {busySending ? (
                    <Spinner size="sm" aria-hidden />
                  ) : (
                    <ArrowUpIcon aria-hidden className="size-4" />
                  )}
                </button>
              </div>
            </form>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}

function BundleQuestionCount({ control }: { readonly control: MailBundleControl }) {
  const gt = useGT();
  if (control.totalQuestions === 0) return null;
  const nextRow =
    control.rows.find((row) =>
      row.openQuestions.some((question) => {
        const answer = row.draft.answers[question.id];
        return answer === undefined || picksTooFew(question, answer);
      }),
    ) ?? control.rows.find((row) => row.openQuestions.length > 0);
  if (nextRow === undefined) return null;
  return (
    <div className="flex">
      <Button
        size="xs"
        variant="ghost"
        onClick={() =>
          document
            .querySelector(`[data-mail-bundle-item="${CSS.escape(nextRow.summary.id)}"]`)
            ?.scrollIntoView({ block: "center" })
        }
      >
        <span className="font-normal tabular-nums text-muted-foreground">
          {gt`${plural(
            { count: control.totalQuestions },
            {
              one: part`${{ answered: control.answeredQuestions }}/${{ count: control.totalQuestions }} question`,
              other: part`${{ answered: control.answeredQuestions }}/${{ count: control.totalQuestions }} questions`,
            },
          )}`}
        </span>
      </Button>
    </div>
  );
}

function BundleCommentStrip({
  control,
  children,
}: {
  readonly control: MailBundleControl;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { comments, canReply, sending } = control;
  const sendPending = useMailVoice()?.sendPending === true;
  const count = comments.length;
  if (count === 0) return null;

  const canEdit = canReply && !sending && !sendPending;
  const folds = count > SHOWN_COMMENTS_AT_FIRST + 1;
  const shown = folds && !expanded ? comments.slice(0, SHOWN_COMMENTS_AT_FIRST) : comments;
  const hiddenCount = comments.length - shown.length;

  const clear = () => {
    const removed = comments.map(({ mailId, comment }) => ({ mailId, comment }));
    control.removeRowComments(removed.map(({ mailId, comment }) => ({ mailId, id: comment.id })));
    const toast = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Removed ${plural({ count }, { one: part`${{ count }} comment`, other: part`${{ count }} comments` })}`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            if (control.putBackRowComments(removed)) toastManager.close(toast);
          },
        },
      }),
    );
  };

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <MapPinIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="truncate font-medium">
              {gt`${plural({ count }, { one: part`${{ count }} comment ready`, other: part`${{ count }} comments ready` })}`}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            {children}
            {canEdit ? (
              <Button size="xs" variant="ghost-muted" onClick={clear}>
                <T context="verb, removes every waiting comment">Clear</T>
              </Button>
            ) : null}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <ComposerBanner.Scroll>
          <ComposerBanner.Children>
            {shown.map((entry) => (
              <BundleWaitingComment
                key={`${entry.mailId}:${entry.comment.id}`}
                entry={entry}
                canEdit={canEdit}
                onOpen={() => control.openRowComment(entry.mailId, entry.comment)}
                onRemove={() =>
                  control.removeRowComments([{ mailId: entry.mailId, id: entry.comment.id }])
                }
              />
            ))}
          </ComposerBanner.Children>
        </ComposerBanner.Scroll>
        {folds ? (
          <ComposerBanner.Row
            render={
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              />
            }
          >
            <ComposerBanner.Icon />
            <ComposerBanner.Content>
              <span className="truncate text-muted-foreground">
                {expanded ? <T>Show fewer</T> : gt`+ ${{ count: hiddenCount }} more`}
              </span>
            </ComposerBanner.Content>
          </ComposerBanner.Row>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function BundleWaitingComment({
  entry,
  canEdit,
  onOpen,
  onRemove,
}: {
  readonly entry: BundleCommentEntry;
  readonly canEdit: boolean;
  readonly onOpen: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const place = mailCommentPlace(entry.messages, entry.comment);
  const placeText =
    place.on === "words"
      ? place.title || entry.mailTitle
      : place.side === "mobile"
        ? gt`${{ position: place.position }} · ${{ title: place.title }} (Mobile)`
        : gt`${{ position: place.position }} · ${{ title: place.title }}`;
  const heading = `${entry.agent} · ${placeText}`;
  return (
    <ComposerBanner.Row>
      <ComposerBanner.Icon />
      <ComposerBanner.Content>
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer gap-2 rounded-sm text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={onOpen}
        >
          <span className="max-w-3/5 shrink-0 truncate font-medium" dir={textDirection(heading)}>
            {heading}
          </span>
          <span className="truncate text-muted-foreground" dir={textDirection(entry.comment.text)}>
            {entry.comment.text}
          </span>
        </button>
      </ComposerBanner.Content>
      {canEdit ? (
        <ComposerBanner.Actions>
          <ComposerBanner.Dismiss
            aria-label={gt`Remove comment on ${{ picture: heading }}`}
            onClick={onRemove}
          />
        </ComposerBanner.Actions>
      ) : null}
    </ComposerBanner.Row>
  );
}

function BundleReplyFileTile({
  environmentId,
  entry,
  onRemove,
}: {
  readonly environmentId: MailBundleControl["environmentId"];
  readonly entry: BundleFileEntry;
  readonly onRemove: (() => void) | null;
}) {
  const isImage = mailFileShows(entry.file) === "image";
  const url = useAssetUrlState(
    environmentId,
    isImage ? { _tag: "mail-file", mailId: entry.mailId, sha256: entry.file.sha256 } : null,
  );
  return (
    <BundleFileTile name={entry.file.name} agent={entry.agent} onRemove={onRemove}>
      {url._tag === "Success" ? (
        <img src={url.url} alt="" className="absolute inset-0 size-full object-cover" />
      ) : (
        <span className="text-2xs text-muted-foreground">{formatBytes(entry.file.bytes)}</span>
      )}
    </BundleFileTile>
  );
}

function BundleFileTile({
  name,
  agent,
  onRemove,
  children,
}: {
  readonly name: string;
  readonly agent: string;
  readonly onRemove: (() => void) | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <li className="relative flex h-18 w-22 flex-col items-center justify-center gap-0.5 overflow-hidden rounded-lg border border-border/80 bg-background px-1.5 pb-4">
      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="w-full truncate text-center text-2xs">{name}</span>
      {children}
      <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-background/90 px-1 py-0.5 text-center text-3xs font-medium text-muted-foreground">
        {agent}
      </span>
      {onRemove ? (
        <span className="absolute top-1 right-1">
          <Button
            variant="media-close"
            size="icon-micro"
            onClick={onRemove}
            aria-label={gt`Remove ${{ name }} for ${{ agent }}`}
          >
            <XIcon />
          </Button>
        </span>
      ) : null}
    </li>
  );
}
