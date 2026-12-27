import { MailSigningBanner } from "./MailSigningBanner";
import { useAtomValue } from "@effect/atom-react";
import { mailPanelForReply } from "@t3tools/client-runtime/state/composer-panel";
import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import { newestReplySeq } from "@t3tools/client-runtime/state/mailQuestions";
import {
  type ComposerAction,
  MAIL_REPLY_MAX_CHARS,
  type MailFile,
  type MailReply,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, FileIcon, XIcon } from "lucide-react";
import { type ClipboardEvent, type KeyboardEvent, type ReactNode, useRef } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { composerSubmissionIntentForKey } from "~/composer-logic";
import { useClientSettings } from "~/hooks/useSettings";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { formatBytes } from "~/lib/formatBytes";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { markdownProseDirection } from "~/textDirection";
import { readerClock } from "~/timestampFormat";

import { ComposerActionRow } from "../chat/ComposerActionRow";
import {
  clipboardHtmlImageContent,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import { ComposerAttachButton, ComposerAttachInput } from "../chat/ComposerAttachmentStrip";
import { composerMainSurfaceClassName, ComposerSurface } from "../chat/ComposerSurface";
import { ComposerPanel, useComposerPanelFill } from "../composer/ComposerPanel";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { MailCommentStrip } from "./MailCommentStrip";
import { useSetSpokenWordsAside, useSpokenReply } from "./mailDictation";
import { readMailDraft, type MailRef } from "./mailDraft";
import { MailQuestionCount } from "./MailQuestionCount";
import { useMailTextCommentsSettlement } from "./MailTextComments";
import { type MailSendSnapshot, type MailReplyControl } from "./useMailReply";

export function MailComposer({ control }: { control: MailReplyControl }) {
  const gt = useGT();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const { mailRef, agent, reply, uploads, chips, sending, canReply } = control;
  const { text } = reply;
  const files = filesWithoutMarkedCopies(reply);
  const { seen, send, awayReason } = control;
  const textComments = useMailTextCommentsSettlement();
  const locked = sending || !canReply;
  const questionCount = <MailQuestionCount control={control} />;
  const { ownerKey, persistentDraft, fitsReply } = useSpokenReply({
    mailRef,
    mail: control.mail,
    isTheirs: control.usersTurn,
  });
  const speech = useTextFieldSpeech({
    environmentId: mailRef.environmentId,
    ownerKey,
    group: ownerKey,
    label: control.mail.title,
    persistentDraft,
    text,
    textareaRef,
    onTextChange: (words) => {
      if (!fitsReply(words)) return false;
      control.setText(words);
    },
    disabled: locked,
  });
  const editLocked = locked || speech.sendPending;

  const panel =
    control.usersTurn && !editLocked && !speech.freezesEditor
      ? mailPanelForReply(control.mail, control.messages)
      : null;
  const panelKey = panel && {
    owner: { environmentId: mailRef.environmentId, id: mailRef.mailId },
    panel: `${newestReplySeq(control.messages)}:${panel.seq}:${panel.page.file}`,
  };
  const fill = useComposerPanelFill(
    panelKey,
    {
      read: () => readMailDraft(mailRef).text,
      write: (next) => {
        if (editLocked || next.length > MAIL_REPLY_MAX_CHARS) return false;
        control.setText(next);
        (textareaRef.current?.ownerDocument.defaultView ?? window).requestAnimationFrame(() => {
          const box = textareaRef.current;
          if (box) box.scrollTop = box.scrollHeight;
        });
        return true;
      },
    },
    { draft: text, maxChars: MAIL_REPLY_MAX_CHARS },
  );

  const done: ComposerAction = { id: "t3-done", label: gt({ context: "closes a mail" })`Done` };
  const takesDone = control.takesDone && !speech.blocksSubmission;
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const setAsideWordsFor = (answers: MailReply["answers"]) => {
    for (const message of control.messages) {
      if (message.by !== "agent") continue;
      for (const question of message.questions ?? []) {
        if (question.id in answers) {
          setSpokenWordsAside({
            mailRef,
            mailTitle: control.mail.title,
            seq: message.seq,
            question,
          });
        }
      }
    }
  };
  const act = (action: ComposerAction) => {
    if (editLocked) return;
    if (action === done) return speech.submitAfterDictation(() => void control.finish());
    const chip = chips.find((each) => each.action === action);
    if (chip) {
      if (speech.preparing || !textComments.settleBeforeSend()) return;
      if (chip.kind === "combined") setAsideWordsFor(chip.answers);
      const snapshot: MailSendSnapshot = control.captureSendSnapshot();
      speech.submitAfterDictation((said, spoken) => void send(said, seen, chip, snapshot, spoken), {
        shouldWithdraw: control.checkOutsideDraftChange,
      });
    }
  };
  const submit = () => {
    if (editLocked || !textComments.settleBeforeSend()) return;
    const snapshot: MailSendSnapshot = control.captureSendSnapshot();
    speech.submitAfterDictation(
      (said, spoken) => void send(said, seen, undefined, snapshot, spoken),
      { shouldWithdraw: control.checkOutsideDraftChange },
    );
  };
  const actionsDisabledReason = canReply
    ? (awayReason ??
      (sending || speech.sendPending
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
    (control.isEmpty && !speech.blocksSubmission && !textComments.hasPendingComment);

  const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const intent = composerSubmissionIntentForKey({
      event: event.nativeEvent,
      keybindings,
      context: {},
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: false,
      sendShortcut,
      prompt: text,
    });
    if (intent !== "foreground") return;
    event.preventDefault();
    if (!submitDisabled) submit();
  };
  const attachPasted = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (editLocked) return;
    const pasted = [...event.clipboardData.files];
    const handles = shouldHandleComposerAttachmentPaste({
      files: pasted,
      plainText: event.clipboardData.getData("text/plain"),
      htmlIsOnlyImage:
        clipboardHtmlImageContent(event.clipboardData.getData("text/html")) === "only-image",
    });
    if (!handles) return;
    event.preventDefault();
    control.addFiles(pasted);
  };

  return (
    <div className="flex flex-col gap-2">
      {control.waiting.length > 0 ? (
        <div className="flex justify-center">
          <Button size="sm-pill" variant="glass" onClick={control.showWaiting}>
            <ArrowDownIcon />
            {gt`${{ agent }} wrote`}
          </Button>
        </div>
      ) : null}
      <ComposerActionRow
        actions={[...chips.map(({ action }) => action), ...(takesDone ? [done] : [])]}
        clock={readerClock(timestampFormat)}
        onAction={act}
        disabledReason={actionsDisabledReason}
      />
      {reply.comments.length > 0 ? null : questionCount}
      {panel ? (
        <div className="has-data-[composer-panel=attached]:-mb-2">
          <ComposerPanel
            key={JSON.stringify(panelKey)}
            environmentId={mailRef.environmentId}
            mail={control.mail}
            panel={panel}
            onFill={fill.onFill}
            onRefused={fill.onRefused}
            refused={fill.refused}
            maxFillChars={fill.maxFillChars}
            state={fill.state}
            replaced={fill.replaced}
          />
        </div>
      ) : null}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <MailSigningBanner
            environmentId={mailRef.environmentId}
            mails={[control.mail]}
            signing={control.signing}
          />
          <MailCommentStrip>{questionCount}</MailCommentStrip>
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
                  {files.map((file) => (
                    <ReplyFile
                      key={file.name}
                      mailRef={mailRef}
                      file={file}
                      onRemove={editLocked ? null : () => control.removeFile(file.name)}
                    />
                  ))}
                  {uploads.map((upload) => (
                    <FileTile
                      key={upload.id}
                      name={upload.file.name}
                      onRemove={editLocked ? null : () => control.stopUpload(upload)}
                    >
                      <span className="text-2xs tabular-nums text-muted-foreground">
                        {gt`${{ percent: Math.round(upload.part * 100) }}%`}
                      </span>
                    </FileTile>
                  ))}
                </ul>
              ) : null}
              <TextFieldDictationCover speech={speech}>
                <textarea
                  ref={textareaRef}
                  data-mail-composer=""
                  data-workspace-focus-default=""
                  dir={markdownProseDirection(text)}
                  rows={2}
                  maxLength={MAIL_REPLY_MAX_CHARS}
                  className="field-sizing-content max-h-64 min-h-[2lh] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-base text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground/70 disabled:opacity-64 sm:text-sm"
                  aria-label={gt`Reply to ${{ agent }}`}
                  placeholder={
                    canReply
                      ? gt`Reply to ${{ agent }}…`
                      : gt`This connection can read mail, not answer it`
                  }
                  value={text}
                  disabled={editLocked}
                  readOnly={speech.freezesEditor}
                  onChange={(event) => {
                    if (!editLocked) control.setText(event.target.value);
                  }}
                  onKeyDown={sendOnEnter}
                  onPaste={attachPasted}
                />
              </TextFieldDictationCover>
              <ComposerAttachInput ref={pickerRef} onPickFiles={control.addFiles} />
              <div className="flex items-center gap-2 px-2.5 pb-2.5">
                <span className="mr-auto flex min-h-11 shrink-0 items-center sm:min-h-8">
                  {editLocked ? null : (
                    <ComposerAttachButton onOpenPicker={() => pickerRef.current?.click()} />
                  )}
                </span>
                <TextFieldSpeechControls speech={speech} disabled={editLocked} />
                {!speech.freezesEditor ? (
                  <MailKindButton
                    kind={control.kind}
                    disabled={editLocked}
                    flip={() => {
                      control.flip();
                      textareaRef.current?.focus({ preventScroll: true });
                    }}
                  />
                ) : null}
                <button
                  type="submit"
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:shadow-none active:inset-shadow-control-pressed disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none"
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

function MailKindButton({
  kind,
  flip,
  disabled,
}: {
  kind: MailReplyControl["kind"];
  flip: () => void;
  disabled: boolean;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      label={
        kind?.is === "chat"
          ? gt`Take this mail off the list when you send`
          : gt`Keep this mail in the list when you send`
      }
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="sm-touch"
          className="min-w-0 shrink aria-hidden:invisible"
          aria-hidden={kind === undefined}
          disabled={disabled || kind === undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={flip}
        />
      }
    >
      <span className="grid min-w-0 justify-items-end text-xs font-normal">
        <span
          className="col-start-1 row-start-1 max-w-full truncate aria-hidden:invisible"
          aria-hidden={kind?.is !== "chat"}
        >
          {gt`Stays open`}
        </span>
        <span
          className="col-start-1 row-start-1 max-w-full truncate aria-hidden:invisible"
          aria-hidden={kind?.is !== "answer"}
        >
          {gt`Leaves when sent`}
        </span>
      </span>
    </SharedTooltipTrigger>
  );
}

function ReplyFile({
  mailRef: { environmentId, mailId },
  file,
  onRemove,
}: {
  mailRef: MailRef;
  file: MailFile;
  onRemove: (() => void) | null;
}) {
  const isImage = mailFileShows(file) === "image";
  const url = useAssetUrlState(
    environmentId,
    isImage ? { _tag: "mail-file", mailId, sha256: file.sha256 } : null,
  );
  return (
    <FileTile name={file.name} onRemove={onRemove}>
      {url._tag === "Success" ? (
        <img src={url.url} alt="" className="absolute inset-0 size-full object-cover" />
      ) : (
        <span className="text-2xs text-muted-foreground">{formatBytes(file.bytes)}</span>
      )}
    </FileTile>
  );
}

function FileTile({
  name,
  onRemove,
  children,
}: {
  name: string;
  onRemove: (() => void) | null;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <li className="relative flex size-16 flex-col items-center justify-center gap-0.5 overflow-hidden rounded-lg border border-border/80 bg-background px-1">
      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="w-full truncate text-center text-2xs">{name}</span>
      {children}
      {onRemove ? (
        <span className="absolute top-1 right-1">
          <Button
            variant="media-close"
            size="icon-micro"
            onClick={onRemove}
            aria-label={gt`Remove ${{ name }}`}
          >
            <XIcon />
          </Button>
        </span>
      ) : null}
    </li>
  );
}
