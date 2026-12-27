import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailPanelForReply } from "@t3tools/client-runtime/state/composer-panel";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import { newestReplySeq } from "@t3tools/client-runtime/state/mailQuestions";
import {
  type ComposerAction,
  MAIL_REPLY_MAX_CHARS,
  type MailFile,
  type MailReply,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { Image } from "expo-image";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, type TextInputInstance, View } from "react-native";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  ComposerSurface,
  useComposerChrome,
} from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Notice } from "../../components/ui/Notice";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import {
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
  type DraftComposerAttachment,
} from "../../lib/composerImages";
import { useImageAssetUrlState } from "../../state/assets";
import { useEnvironmentPresentation } from "../../state/presentation";
import { ComposerActionRow } from "../threads/ComposerActionRow";
import { ComposerAttachmentButton } from "../threads/ComposerAttachmentButton";
import { ComposerPanel, useComposerPanelFill } from "../threads/ComposerPanel";
import { useReaderClock } from "../threads/useMessageTimeFormatter";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
  VoiceWaveform,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import { useMailCommentSettlement } from "./mailCommentEditor";
import { MailCommentStrip } from "./MailCommentStrip";
import { MailSigningBanner } from "./MailSigningBanner";
import {
  useNotifyLeftBeforeSending,
  useSetSpokenWordsAside,
  useSpokenReply,
} from "./mailDictation";
import { readMailDraft, type MailRef } from "./mailDraft";
import { isMailSending } from "./mailSend";
import type { LocalMailUploadFile } from "./mailUpload";
import { beginMailUploadPrep } from "./mailUploads";
import { useIsMailDictationEnabled } from "./MailVoice";
import type { MailReplyControl } from "./useMailReply";

export function toUploadFiles(
  attachments: ReadonlyArray<DraftComposerAttachment>,
): ReadonlyArray<LocalMailUploadFile> {
  return attachments.flatMap((attachment): ReadonlyArray<LocalMailUploadFile> => {
    const uri =
      attachment.fileUri ?? (attachment.type === "image" ? attachment.previewUri : undefined);
    if (uri === undefined) return [];
    return [
      {
        uri,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      },
    ];
  });
}

export function MailComposer(props: {
  readonly control: MailReplyControl;
  readonly bottomInset: number;
  readonly contentMaxWidth?: number;
  readonly onHeightChange?: (height: number) => void;
  readonly onFocusChange?: (focused: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const inputRef = useRef<TextInputInstance>(null);
  const chrome = useComposerChrome();
  const clock = useReaderClock();
  const { hasPendingComment, settleBeforeSend } = useMailCommentSettlement();
  const notifyLeftBeforeSending = useNotifyLeftBeforeSending();
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const { control } = props;
  const { mailRef, agent, reply, uploads, chips, sending, canReply, awayReason, seen, send } =
    control;
  const { text } = reply;
  const [selection, setSelection] = useState<ComposerEditorSelection | null>(null);
  const effectiveSelection =
    selection === null
      ? { start: text.length, end: text.length }
      : {
          start: Math.min(selection.start, text.length),
          end: Math.min(selection.end, text.length),
        };
  const files = filesWithoutMarkedCopies(reply);
  const locked = sending || !canReply;
  const sendLocked = locked || awayReason !== null;
  const { ownerKey, persistentDraft, fitsReply } = useSpokenReply({
    mailRef,
    mail: control.mail,
    isTheirs: control.usersTurn,
  });
  const dictationEnabled = useIsMailDictationEnabled();
  const voiceInput = useVoiceInputController({
    ownerKey,
    group: ownerKey,
    endsOnLeave: true,
    label: control.mail.title,
    readDraftMessage: () => readMailDraft(mailRef, control.mail).text,
    readResetGeneration: () => 0,
    persistentDraft,
    selection: effectiveSelection,
    readSelection: () => effectiveSelection,
    disabled: locked,
    hidden: locked || !dictationEnabled,
    onReveal: () => inputRef.current?.focus(),
    onLeftBeforeSending: (areWordsKept) =>
      notifyLeftBeforeSending({ title: control.mail.title, areWordsKept }),
    onChangeDraftMessage: (next) => {
      if (!fitsReply(next)) return false;
      control.setText(next);
    },
    onChangeSelection: setSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(voiceInput.state, m);
  const dictationCoversDraft =
    !voiceInput.draftHadText &&
    (voiceInput.state.phase === "recording" ||
      voiceInput.state.phase === "transcribing" ||
      voiceInput.state.phase === "post-processing");
  const dictationLevelFloats =
    voiceInput.draftHadText &&
    (voiceInput.state.phase === "recording" || voiceInput.state.phase === "transcribing");
  const panel =
    control.usersTurn && canReply && !voiceInput.freezesEditor
      ? mailPanelForReply(control.mail, control.messages)
      : null;
  const panelKey =
    panel === null
      ? null
      : {
          owner: { environmentId: mailRef.environmentId, id: mailRef.mailId },
          panel: `${newestReplySeq(control.messages)}:${panel.seq}:${panel.page.file}`,
        };
  const fill = useComposerPanelFill(
    panelKey,
    {
      read: () => readMailDraft(mailRef, control.mail).text,
      write: (next) => {
        if (locked || isMailSending(mailRef) || next.length > MAIL_REPLY_MAX_CHARS) return false;
        if (next !== readMailDraft(mailRef, control.mail).text) control.setText(next);
        const end = next.length;
        requestAnimationFrame(() => inputRef.current?.setSelection(end, end));
        return true;
      },
    },
    { draft: text, maxChars: MAIL_REPLY_MAX_CHARS },
  );
  const { presentation } = useEnvironmentPresentation(mailRef.environmentId);
  const maxUploadBytes =
    presentation?.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ??
    PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  const supportsFiles =
    presentation?.serverConfig?.environment.capabilities.fileAttachments !== undefined;

  let doneId = "t3-done";
  while (chips.some(({ action }) => action.id === doneId)) doneId = `${doneId}-close`;
  const doneAction: ComposerAction = {
    id: doneId,
    label: gt({ context: "closes a mail" })`Done`,
  };
  const takesDone = control.takesDone && !hasPendingComment && !voiceInput.groupBusy;
  const actions: ReadonlyArray<ComposerAction> = [
    ...chips.map(({ action }) => action),
    ...(takesDone ? [doneAction] : []),
  ];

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

  const handleAction = (action: ComposerAction) => {
    if (voiceInput.groupPreparing || !settleBeforeSend()) return;
    if (action === doneAction) {
      voiceInput.submitAfterDictation(() => void control.finish());
      return;
    }
    const chip = chips.find((each) => each.action === action);
    if (chip) {
      if (chip.kind === "combined") setAsideWordsFor(chip.answers);
      voiceInput.submitAfterDictation(
        () => void send(readMailDraft(mailRef, control.mail).text, seen, chip),
      );
    }
  };

  const editLocked = locked || voiceInput.sendPending;
  const preparingCount = control.preparingCount ?? 0;
  const uploading = control.uploading === true || uploads.length > 0 || preparingCount > 0;
  const submitDisabled =
    sendLocked ||
    voiceInput.sendPending ||
    uploading ||
    voiceInput.groupPreparing ||
    (control.isEmpty && !voiceInput.groupBusy && !hasPendingComment);

  const handlePickMedia = (source: ComposerMediaSource): Promise<void> => {
    let releasePrep: (() => void) | null = null;
    return pickComposerMedia({
      source,
      existingCount: files.length + uploads.length,
      maxVideoBytes: supportsFiles ? maxUploadBytes : undefined,
      onSelectionPicked: (count) => {
        releasePrep = beginMailUploadPrep(mailRef, count);
      },
    })
      .then((picked) => {
        const ready = toUploadFiles(picked.attachments);
        if (ready.length > 0) control.addFiles(ready, picked.error);
        else if (picked.error) control.setNoticeError(picked.error);
      })
      .finally(() => {
        releasePrep?.();
      });
  };

  const handlePickFiles = (): Promise<void> => {
    let releasePrep: (() => void) | null = null;
    return pickComposerFiles({
      existingCount: files.length + uploads.length,
      maxBytes: maxUploadBytes,
      onSelectionPicked: (count) => {
        releasePrep = beginMailUploadPrep(mailRef, count);
      },
    })
      .then((picked) => {
        const ready = toUploadFiles(picked.files);
        if (ready.length > 0) control.addFiles(ready, picked.error);
        else if (picked.error) control.setNoticeError(picked.error);
      })
      .finally(() => {
        releasePrep?.();
      });
  };

  const textDir = markdownProseDirection(text);

  return (
    <View
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      className="bg-screen px-3"
      style={{ paddingTop: 6, paddingBottom: props.bottomInset + COMPOSER_BOTTOM_GUTTER }}
    >
      <View
        className="w-full gap-2 self-center"
        style={props.contentMaxWidth ? { maxWidth: props.contentMaxWidth } : undefined}
      >
        {control.waiting.length > 0 ? (
          <View className="items-center">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`${{ agent }} wrote`}
              onPress={control.showWaiting}
              className="min-h-[36px] flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 active:opacity-75"
            >
              <SymbolView name="arrow.down" size={13} tintColorClassName="accent-icon" />
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {gt`${{ agent }} wrote`}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {control.notice !== null ? (
          <Notice
            message={control.notice.message}
            tone={control.notice.tone}
            icon={control.notice.tone === "danger" ? "exclamationmark.triangle" : "info.circle"}
            onDismiss={control.dismissNotice}
          />
        ) : null}

        <MailSigningBanner
          environmentId={mailRef.environmentId}
          mails={[control.mail]}
          disabled={
            sendLocked ||
            voiceInput.groupBusy ||
            voiceInput.groupPreparing ||
            voiceInput.sendPending ||
            uploading
          }
          signing={
            control.signing === undefined
              ? undefined
              : {
                  ...control.signing,
                  retry: (unsigned) => {
                    if (!settleBeforeSend()) return;
                    control.signing.retry(unsigned);
                  },
                }
          }
        />

        <MailCommentStrip />

        <ComposerActionRow
          actions={actions}
          clock={clock}
          onAction={handleAction}
          disabled={sendLocked || voiceInput.sendPending || uploading || voiceInput.groupPreparing}
        />

        {dictationLevelFloats ? (
          <ComposerDictationLevelPill audioLevels={voiceInput.audioLevels} />
        ) : null}

        <ComposerDictationError
          floating
          error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
          code={voiceInput.state.errorCode}
          onDismiss={voiceInput.cancel}
        />

        <View>
          {panel ? (
            <ComposerPanel
              environmentId={mailRef.environmentId}
              mail={control.mail}
              panel={panel}
              refused={fill.refused}
              onFill={(rawFill, pick) => {
                if (editLocked || isMailSending(mailRef)) return false;
                return fill.onFill(rawFill, pick);
              }}
              onRefused={() => {
                if (editLocked || isMailSending(mailRef)) return;
                fill.onRefused();
              }}
              maxFillChars={fill.maxFillChars}
            />
          ) : null}

          <ComposerSurface
            style={{
              borderRadius: chrome.borderRadius,
              borderCurve: "continuous",
              paddingHorizontal: 8,
              paddingVertical: Math.max(4, chrome.paddingVertical),
            }}
          >
            {preparingCount > 0 ? (
              <View
                accessible
                accessibilityRole="progressbar"
                accessibilityLiveRegion="polite"
                className="flex-row items-center gap-2 px-2 pb-1 pt-1.5"
              >
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
                <Text textRole="caption" className="tabular-nums text-foreground-muted">
                  {gt`${plural(
                    { count: preparingCount },
                    {
                      one: part`Preparing ${{ count: preparingCount }} file`,
                      other: part`Preparing ${{ count: preparingCount }} files`,
                    },
                  )}`}
                </Text>
              </View>
            ) : null}
            {files.length + uploads.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                accessibilityLabel={gt`Attached files`}
                contentContainerStyle={{
                  gap: 8,
                  paddingHorizontal: 6,
                  paddingTop: 6,
                  paddingBottom: 4,
                }}
              >
                {files.map((file) => (
                  <ReplyFileTile
                    key={file.name}
                    mailRef={mailRef}
                    file={file}
                    onRemove={editLocked ? null : () => control.removeFile(file.name)}
                  />
                ))}
                {uploads.map((upload) => (
                  <AttachmentTile
                    key={upload.id}
                    name={upload.file.name}
                    onRemove={editLocked ? null : () => control.stopUpload(upload)}
                  >
                    <Text textRole="caption" className="tabular-nums text-foreground-muted">
                      {gt`${{ percent: Math.round(upload.part * 100) }}%`}
                    </Text>
                  </AttachmentTile>
                ))}
              </ScrollView>
            ) : null}

            <View className="flex-row items-end gap-1">
              {locked ? null : (
                <ComposerAttachmentButton
                  size={chrome.controlSize}
                  disabled={editLocked}
                  supportsFiles={supportsFiles}
                  onPickMedia={handlePickMedia}
                  onPickFiles={handlePickFiles}
                />
              )}

              <View className="relative min-w-0 flex-1 justify-center">
                <TextInput
                  ref={inputRef}
                  multiline
                  maxLength={MAIL_REPLY_MAX_CHARS}
                  editable={!editLocked && !voiceInput.freezesEditor}
                  accessibilityLabel={gt`Reply to ${{ agent }}`}
                  placeholder={
                    canReply
                      ? gt`Reply to ${{ agent }}…`
                      : gt`This connection can read mail, not answer it`
                  }
                  placeholderTextColorClassName="accent-placeholder"
                  selectionColorClassName="accent-focus/32"
                  cursorColorClassName="accent-focus"
                  selectionHandleColorClassName="accent-focus"
                  value={text}
                  onChangeText={(next) => {
                    setSelection({ start: next.length, end: next.length });
                    control.setText(next);
                  }}
                  onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
                  onFocus={() => props.onFocusChange?.(true)}
                  onBlur={() => props.onFocusChange?.(false)}
                  className={cn(
                    "max-h-48 min-h-[40px] px-2 py-2.5 text-base text-foreground",
                    locked && "opacity-60",
                  )}
                  style={[
                    textDir ? { writingDirection: textDir } : undefined,
                    dictationCoversDraft ? { opacity: 0 } : undefined,
                  ]}
                />
                {dictationCoversDraft ? (
                  <View
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    pointerEvents="none"
                    className="absolute inset-0 justify-center px-2"
                  >
                    <VoiceWaveform audioLevels={voiceInput.audioLevels} height={28} />
                  </View>
                ) : null}
              </View>

              {locked || !dictationEnabled ? null : (
                <ComposerDictationButton
                  size={chrome.controlSize}
                  state={voiceInput.state}
                  statusLabel={voicePresentation.statusLabel}
                  isAvailable={voiceInput.isAvailable}
                  disabled={locked}
                  onStart={voiceInput.start}
                  onStop={voiceInput.stop}
                  onCancel={voiceInput.cancel}
                />
              )}

              {sending ? (
                <View
                  accessible
                  accessibilityRole="progressbar"
                  accessibilityLabel={gt`Sending`}
                  className="size-[44px] items-center justify-center"
                >
                  <AppActivityIndicator />
                </View>
              ) : (
                <ComposerActionButton
                  size={chrome.controlSize}
                  accessibilityLabel={
                    voiceInput.sendPending
                      ? gt`Sending`
                      : gt({ context: "verb, sends the reply" })`Send`
                  }
                  icon="arrow.up"
                  variant="primary"
                  disabled={submitDisabled}
                  onPress={() => {
                    if (!settleBeforeSend()) return;
                    voiceInput.submitAfterDictation(
                      () => void send(readMailDraft(mailRef, control.mail).text, seen),
                    );
                  }}
                />
              )}
            </View>
          </ComposerSurface>
        </View>
      </View>
    </View>
  );
}

function ReplyFileTile(props: {
  readonly mailRef: MailRef;
  readonly file: MailFile;
  readonly onRemove: (() => void) | null;
}) {
  const { mailRef, file, onRemove } = props;
  const isImage = mailFileShows(file) === "image";
  const resource = { _tag: "mail-file", mailId: mailRef.mailId, sha256: file.sha256 } as const;
  const asset = useImageAssetUrlState(mailRef.environmentId, isImage ? resource : null);

  return (
    <AttachmentTile name={file.name} onRemove={onRemove}>
      {asset._tag === "Success" ? (
        <Image
          source={{
            uri: asset.url,
            cacheKey: assetImageCacheKey(mailRef.environmentId, resource),
          }}
          contentFit="cover"
          cachePolicy="memory-disk"
          accessible={false}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
      ) : (
        <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
          {formatBytes(file.bytes)}
        </Text>
      )}
    </AttachmentTile>
  );
}

function AttachmentTile(props: {
  readonly name: string;
  readonly onRemove: (() => void) | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <View className="relative size-16 items-center justify-center gap-0.5 overflow-hidden rounded-xl border border-border bg-screen px-1">
      <SymbolView name="doc" size={16} tintColorClassName="accent-icon-muted" />
      <Text textRole="caption" numberOfLines={1} className="w-full text-center text-foreground">
        {props.name}
      </Text>
      {props.children}
      {props.onRemove ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove ${{ name: props.name }}`}
          onPress={props.onRemove}
          hitSlop={6}
          className="absolute top-1 right-1 size-5 items-center justify-center rounded-full bg-black/70 active:opacity-75"
        >
          <SymbolView name="xmark" size={10} tintColor="#ffffff" />
        </Pressable>
      ) : null}
    </View>
  );
}
