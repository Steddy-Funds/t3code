import type { MenuAction } from "@react-native-menu/menu";
import { mailCommentPlace } from "@t3tools/client-runtime/mail-pins";
import { bundleVoiceOwnerKey } from "@t3tools/client-runtime/state/mailBundle";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import { picksTooFew } from "@t3tools/client-runtime/state/mailQuestions";
import {
  type ComposerAction,
  MAIL_REPLY_MAX_CHARS,
  type MailComment,
  type MailId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import { useFocusEffect } from "@react-navigation/native";
import { Image } from "expo-image";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";

import type { ComposerEditorSelection } from "../../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  ComposerSurface,
  useComposerChrome,
} from "../../../components/ComposerSurface";
import { ComposerActionButton } from "../../../components/ComposerToolbar";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Menu } from "../../../components/ui/Menu";
import { Notice } from "../../../components/ui/Notice";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { assetImageCacheKey } from "../../../lib/assetImageSource";
import { cn } from "../../../lib/cn";
import {
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
} from "../../../lib/composerImages";
import { useImageAssetUrlState } from "../../../state/assets";
import { appAtomRegistry } from "../../../state/atom-registry";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { ComposerActionRow } from "../../threads/ComposerActionRow";
import { useComposerCamera } from "../../threads/ComposerCamera";
import { useReaderClock } from "../../threads/useMessageTimeFormatter";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
  VoiceWaveform,
} from "../../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";
import { whenVoiceOwnerIdle } from "../../voice-input/VoiceInputProvider";
import { mailboxEnvironment } from "../mailboxState";
import { toUploadFiles } from "../MailComposer";
import { MailSigningBanner } from "../MailSigningBanner";
import {
  notifyUnsavedSpokenWords,
  openMailForVoice,
  useNotifyLeftBeforeSending,
} from "../mailDictation";
import { readLoadedMail } from "../mailDraft";
import { isMailBeingAnswered } from "../mailSend";
import { useMailTextCommentLabel } from "../MailTextComments";
import { beginMailUploadPrep } from "../mailUploads";
import { useIsMailDictationEnabled, useMailVoice } from "../MailVoice";
import {
  type BundleCommentEntry,
  type BundleFileEntry,
  isBundleMailTheirs,
  type MailBundleControl,
  openBundleMailsOf,
  writeLoadedBundleSharedText,
} from "./useMailBundle";

const SHOWN_COMMENTS_AT_FIRST = 2;

export function MailBundleComposer(props: {
  readonly control: MailBundleControl;
  readonly bottomInset: number;
  readonly contentMaxWidth?: number;
  readonly onScrollToRow: (mailId: MailId) => void;
  readonly onHeightChange?: (height: number) => void;
  readonly onFocusChange?: (focused: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const inputRef = useRef<TextInputInstance>(null);
  const chrome = useComposerChrome();
  const { scale } = useAndroidControlSizing();
  const { camera, captureMedia } = useComposerCamera();
  const clock = useReaderClock();
  const notifyLeftBeforeSending = useNotifyLeftBeforeSending();
  const { control, onScrollToRow } = props;
  const {
    environmentId,
    bundle,
    rows,
    allLoaded,
    hasLoadedOnce,
    canReply,
    sending,
    awayReason,
    notice,
    composerText,
    composerLimitError,
    yesAllPlan,
    files,
    uploads,
  } = control;

  const [selection, setSelection] = useState<ComposerEditorSelection | null>(null);
  const effectiveSelection =
    selection === null
      ? { start: composerText.length, end: composerText.length }
      : {
          start: Math.min(selection.start, composerText.length),
          end: Math.min(selection.end, composerText.length),
        };
  const locked = sending || !canReply;
  const editorLocked = locked || !hasLoadedOnce;
  const bundleOwnerKey = bundleVoiceOwnerKey(environmentId, bundle.id);
  const mailIdsKey = JSON.stringify(rows.map((row) => row.summary.id));
  useFocusEffect(
    useCallback(() => {
      const ids = JSON.parse(mailIdsKey) as ReadonlyArray<MailId>;
      const releases = ids.map((mailId) =>
        appAtomRegistry.mount(mailboxEnvironment.mail({ environmentId, input: { mailId } })),
      );
      return () => {
        whenVoiceOwnerIdle(bundleOwnerKey, () => {
          for (const release of releases) release();
        });
      };
    }, [bundleOwnerKey, environmentId, mailIdsKey]),
  );
  const dictationEnabled = useIsMailDictationEnabled();
  const voiceInput = useVoiceInputController({
    ownerKey: hasLoadedOnce ? bundleOwnerKey : `${bundleOwnerKey}:loading`,
    group: bundleOwnerKey,
    endsOnLeave: true,
    label: bundle.title,
    readDraftMessage: () => control.readDictationSnapshot().sharedText,
    readResetGeneration: () => 0,
    selection: effectiveSelection,
    readSelection: () => effectiveSelection,
    disabled: editorLocked,
    hidden: locked || !dictationEnabled,
    onReveal: () => inputRef.current?.focus(),
    onLeftBeforeSending: (areWordsKept) =>
      notifyLeftBeforeSending({ title: bundle.title, areWordsKept }),
    persistentDraft: {
      readStoredText: () => control.readDictationSnapshot().sharedText,
      commitStoredText: (text) => {
        const { loadedMailIds, sharedText } = control.readDictationSnapshot();
        const openMails = openBundleMailsOf(
          environmentId,
          bundle.id,
          appAtomRegistry,
          loadedMailIds,
        );
        const loadedRows = openMails.flatMap((mail) => {
          if (!loadedMailIds.has(mail.id)) return [];
          if (isMailBeingAnswered({ environmentId, mailId: mail.id })) return [];
          const detail = readLoadedMail({ environmentId, mailId: mail.id });
          return detail !== null && isBundleMailTheirs(detail) ? [{ mailId: mail.id, detail }] : [];
        });
        const written = writeLoadedBundleSharedText({
          environmentId,
          previousShared: sharedText,
          nextShared: text,
          rows: loadedRows,
        });
        if (written.ok) {
          control.noteOffscreenSharedText(text);
          const writtenIds = new Set(written.writtenIds);
          if (text !== "" && openMails.some(({ id }) => !writtenIds.has(id))) {
            notifyUnsavedSpokenWords({
              title: gt`Couldn't keep shared reply`,
              text,
              copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
            });
          }
          return true;
        }
        notifyUnsavedSpokenWords({
          title:
            written.reason === "too_long"
              ? gt`Couldn't save dictated reply: too long for one message`
              : gt`Couldn't save dictated reply`,
          text,
          copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
        });
        return false;
      },
      open: () => {
        const openMails = openBundleMailsOf(environmentId, bundle.id);
        openMailForVoice(environmentId, openMails[0]?.id ?? bundle.leadMailId);
      },
    },
    onChangeDraftMessage: (next) => {
      const result = control.setComposerText(next);
      if (result === "ok") return true;
      notifyUnsavedSpokenWords({
        title:
          result === "too_long"
            ? gt`Couldn't save dictated reply: too long for one message`
            : gt`Couldn't save dictated reply`,
        text: next,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      });
      return false;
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
  const { presentation } = useEnvironmentPresentation(environmentId);
  const maxUploadBytes =
    presentation?.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ??
    PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  const supportsFiles =
    presentation?.serverConfig?.environment.capabilities.fileAttachments !== undefined;
  const editLocked = locked || voiceInput.sendPending;
  const anyRowAttachable = rows.some((row) => row.detail !== null && row.usersTurn);
  const attachDisabled = editorLocked || voiceInput.sendPending || !anyRowAttachable;

  const attachRowActions: MenuAction[] = rows.map((row) => {
    const rowDisabled = locked || !row.usersTurn || row.detail === null;
    const rowTitle = row.detail?.title ?? row.summary.title;
    const subactions: MenuAction[] = [
      {
        id: `camera:${row.summary.id}`,
        title: supportsFiles ? gt`Take Photo or Video` : gt`Take Photo`,
        image: "camera",
      },
      {
        id: `photos:${row.summary.id}`,
        title: gt`Photo Library`,
        image: "photo",
      },
      ...(supportsFiles
        ? [
            {
              id: `files:${row.summary.id}`,
              title: gt`Choose Files`,
              image: "folder",
            } satisfies MenuAction,
          ]
        : []),
    ];
    return {
      id: `row:${row.summary.id}`,
      title: `${row.index + 1}. ${row.agent}`,
      subtitle: rowTitle,
      ...(rowDisabled ? { attributes: { disabled: true } } : { subactions }),
    };
  });

  const handleAttachMedia = (mailId: MailId, source: ComposerMediaSource): Promise<void> => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (row?.detail == null || !row.usersTurn) return Promise.resolve();
    let releasePrep: (() => void) | null = null;
    return pickComposerMedia({
      source,
      existingCount: row.draft.files.length + row.uploads.length,
      maxVideoBytes: supportsFiles ? maxUploadBytes : undefined,
      onSelectionPicked: (count) => {
        releasePrep = beginMailUploadPrep({ environmentId, mailId }, count);
      },
    })
      .then((picked) => {
        const ready = toUploadFiles(picked.attachments);
        if (ready.length > 0) control.addRowFiles(mailId, ready, picked.error);
        else if (picked.error) control.setNoticeError(picked.error);
      })
      .finally(() => {
        releasePrep?.();
      });
  };

  const handleAttachFiles = (mailId: MailId): Promise<void> => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (row?.detail == null || !row.usersTurn) return Promise.resolve();
    let releasePrep: (() => void) | null = null;
    return pickComposerFiles({
      existingCount: row.draft.files.length + row.uploads.length,
      maxBytes: maxUploadBytes,
      onSelectionPicked: (count) => {
        releasePrep = beginMailUploadPrep({ environmentId, mailId }, count);
      },
    })
      .then((picked) => {
        const ready = toUploadFiles(picked.files);
        if (ready.length > 0) control.addRowFiles(mailId, ready, picked.error);
        else if (picked.error) control.setNoticeError(picked.error);
      })
      .finally(() => {
        releasePrep?.();
      });
  };

  const handleAttachMenuAction = (eventId: string) => {
    const separator = eventId.indexOf(":");
    if (separator <= 0) return;
    const kind = eventId.slice(0, separator);
    const mailId = eventId.slice(separator + 1) as MailId;
    if (kind === "camera") void handleAttachMedia(mailId, { captureMedia });
    else if (kind === "photos") void handleAttachMedia(mailId, "library");
    else if (kind === "files") void handleAttachFiles(mailId);
  };

  const attachLabel = gt`Attach file to a row`;
  const attachButton = (
    <Pressable
      accessibilityLabel={attachLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: attachDisabled }}
      disabled={attachDisabled}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
    >
      <SymbolView
        name="paperclip"
        size={Math.round((chrome.controlSize === "large" ? 22 : 18) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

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
  const takesDone = control.takesDone && !control.hasPendingRowComment && !voiceInput.groupBusy;
  const actions: ReadonlyArray<ComposerAction> = [
    ...(yesAllAction === null ? [] : [yesAllAction]),
    ...(takesDone ? [doneAction] : []),
  ];

  const handleAction = (action: ComposerAction) => {
    if (voiceInput.groupPreparing) return;
    if (action === doneAction) {
      const snapshot = control.captureSendSnapshot();
      voiceInput.submitAfterDictation(() => void control.finish(snapshot));
      return;
    }
    if (action === yesAllAction) {
      if (!control.settleRowComments()) return;
      const snapshot = control.captureSendSnapshot();
      voiceInput.submitAfterDictation(() => void control.send(undefined, "yes_all", snapshot));
    }
  };

  const submitDisabled =
    editLocked ||
    awayReason !== null ||
    control.uploading ||
    voiceInput.groupPreparing ||
    !allLoaded ||
    (control.isAllEmpty && !voiceInput.groupBusy && !control.hasPendingRowComment);

  const actionsDisabled =
    editLocked ||
    awayReason !== null ||
    !allLoaded ||
    control.uploading ||
    voiceInput.groupPreparing;

  const submit = () => {
    if (!control.settleRowComments()) return;
    const snapshot = control.captureSendSnapshot();
    voiceInput.submitAfterDictation(() => void control.send(undefined, "normal", snapshot));
  };

  const textDir = markdownProseDirection(composerText);
  const questionCount = <BundleQuestionCount control={control} onScrollToRow={onScrollToRow} />;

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
        {notice !== null ? (
          <Notice
            message={notice.message}
            tone={notice.tone}
            icon={notice.tone === "danger" ? "exclamationmark.triangle" : "info.circle"}
            onDismiss={control.dismissNotice}
          />
        ) : null}

        <MailSigningBanner
          environmentId={environmentId}
          mails={rows.flatMap((row) => (row.detail === null ? [] : [row.detail]))}
          disabled={
            editLocked ||
            awayReason !== null ||
            control.uploading ||
            voiceInput.groupBusy ||
            voiceInput.groupPreparing ||
            voiceInput.sendPending
          }
          signing={control.signing}
        />

        <BundleCommentStrip control={control} trailing={questionCount} />
        {control.comments.length > 0 ? null : questionCount}

        <ComposerActionRow
          actions={actions}
          clock={clock}
          onAction={handleAction}
          disabled={actionsDisabled}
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

        <ComposerSurface
          style={{
            borderRadius: chrome.borderRadius,
            borderCurve: "continuous",
            paddingHorizontal: 8,
            paddingVertical: Math.max(4, chrome.paddingVertical),
          }}
        >
          {control.preparingCount > 0 ? (
            <View
              accessible
              accessibilityRole="progressbar"
              accessibilityLiveRegion="polite"
              className="flex-row items-center gap-2 px-2 pb-1 pt-1.5"
            >
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              <Text textRole="caption" className="tabular-nums text-foreground-muted">
                {gt`${plural(
                  { count: control.preparingCount },
                  {
                    one: part`Preparing ${{ count: control.preparingCount }} file`,
                    other: part`Preparing ${{ count: control.preparingCount }} files`,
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
              {files.map((entry) => (
                <BundleReplyFileTile
                  key={`${entry.mailId}:${entry.file.name}`}
                  environmentId={environmentId}
                  entry={entry}
                  onRemove={
                    editLocked ? null : () => control.removeRowFile(entry.mailId, entry.file.name)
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
                  <Text textRole="caption" className="tabular-nums text-foreground-muted">
                    {gt`${{ percent: Math.round(entry.upload.part * 100) }}%`}
                  </Text>
                </BundleFileTile>
              ))}
            </ScrollView>
          ) : null}

          <View className="flex-row items-end gap-1">
            {camera}
            {locked ? null : attachDisabled ? (
              attachButton
            ) : (
              <Menu
                title={gt`Attach file to…`}
                accessible
                accessibilityLabel={attachLabel}
                accessibilityRole="button"
                actions={attachRowActions}
                onPressAction={({ nativeEvent }) => handleAttachMenuAction(nativeEvent.event)}
              >
                {attachButton}
              </Menu>
            )}
            <View className="relative min-w-0 flex-1 justify-center">
              <TextInput
                ref={inputRef}
                multiline
                maxLength={MAIL_REPLY_MAX_CHARS}
                editable={!editorLocked && !voiceInput.sendPending && !voiceInput.freezesEditor}
                accessibilityLabel={gt`Reply to all ${{ count: rows.length }}`}
                placeholder={
                  canReply
                    ? gt`Reply to all ${{ count: rows.length }}…`
                    : gt`This connection can read mail, not answer it`
                }
                placeholderTextColorClassName="accent-placeholder"
                selectionColorClassName="accent-focus/32"
                cursorColorClassName="accent-focus"
                selectionHandleColorClassName="accent-focus"
                value={composerText}
                onChangeText={(next) => {
                  setSelection({ start: next.length, end: next.length });
                  control.setComposerText(next);
                }}
                onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
                onFocus={() => props.onFocusChange?.(true)}
                onBlur={() => props.onFocusChange?.(false)}
                className={cn(
                  "max-h-48 min-h-[40px] px-2.5 py-2.5 text-base text-foreground",
                  editorLocked && "opacity-60",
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
                  className="absolute inset-0 justify-center px-2.5"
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
                disabled={editorLocked}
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
                onPress={submit}
              />
            )}
          </View>

          {composerLimitError !== null ? (
            <Text
              textRole="caption"
              accessibilityLiveRegion="polite"
              className="px-2.5 pb-1 text-danger-foreground"
            >
              {composerLimitError}
            </Text>
          ) : null}
        </ComposerSurface>
      </View>
    </View>
  );
}

function BundleQuestionCount(props: {
  readonly control: MailBundleControl;
  readonly onScrollToRow: (mailId: MailId) => void;
}) {
  const gt = useGT();
  const { control, onScrollToRow } = props;
  if (control.totalQuestions === 0) return null;
  const nextRow =
    control.rows.find((row) =>
      row.openQuestions.some((question) => {
        const answer = row.draft.answers[question.id];
        return answer === undefined || picksTooFew(question, answer);
      }),
    ) ?? control.rows.find((row) => row.openQuestions.length > 0);
  if (nextRow === undefined) return null;

  const label = gt`${plural(
    { count: control.totalQuestions },
    {
      one: part`${{ answered: control.answeredQuestions }}/${{ count: control.totalQuestions }} question`,
      other: part`${{ answered: control.answeredQuestions }}/${{ count: control.totalQuestions }} questions`,
    },
  )}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => onScrollToRow(nextRow.summary.id)}
      hitSlop={6}
      className="self-start rounded-lg px-1.5 py-0.5 active:bg-subtle"
    >
      <Text textRole="caption" numberOfLines={1} className="tabular-nums text-foreground-muted">
        {label}
      </Text>
    </Pressable>
  );
}

function BundleCommentStrip(props: {
  readonly control: MailBundleControl;
  readonly trailing?: ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [cleared, setCleared] = useState<ReadonlyArray<{
    readonly mailId: MailId;
    readonly comment: MailComment;
  }> | null>(null);
  const { control, trailing } = props;
  const { comments, canReply, sending } = control;
  const sendPending = useMailVoice()?.sendPending === true;
  const count = comments.length;
  const canEdit = canReply && !sending && !sendPending;

  if (count > 0 && cleared !== null) setCleared(null);

  if (count === 0) {
    if (cleared === null || cleared.length === 0) return null;
    const removedCount = cleared.length;
    return (
      <View
        accessibilityLiveRegion="polite"
        className="flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-2"
      >
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 text-foreground-muted"
        >
          {gt`Removed ${plural(
            { count: removedCount },
            {
              one: part`${{ count: removedCount }} comment`,
              other: part`${{ count: removedCount }} comments`,
            },
          )}`}
        </Text>
        {canEdit ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Undo`}
            onPress={() => {
              if (control.putBackRowComments(cleared)) setCleared(null);
            }}
            hitSlop={8}
            className="px-2 py-1 active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-semibold text-primary-text">
              <T>Undo</T>
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss message`}
          onPress={() => setCleared(null)}
          hitSlop={8}
          className="size-6 items-center justify-center active:opacity-70"
        >
          <SymbolView name="xmark" size={13} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </View>
    );
  }

  const folds = count > SHOWN_COMMENTS_AT_FIRST + 1;
  const shown = folds && !expanded ? comments.slice(0, SHOWN_COMMENTS_AT_FIRST) : comments;
  const hiddenCount = comments.length - shown.length;

  const handleClear = () => {
    if (!canEdit) return;
    const removed = comments.map(({ mailId, comment }) => ({ mailId, comment }));
    control.removeRowComments(removed.map(({ mailId, comment }) => ({ mailId, id: comment.id })));
    setCleared(removed);
  };

  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <View className="flex-row items-center gap-2 px-3.5 py-2">
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="pin" size={14} tintColorClassName="accent-primary" />
        </View>
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 font-t3-semibold text-foreground"
        >
          {gt`${plural(
            { count },
            { one: part`${{ count }} comment ready`, other: part`${{ count }} comments ready` },
          )}`}
        </Text>
        {trailing}
        {canEdit ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({ context: "verb, removes every waiting comment" })`Clear`}
            onPress={handleClear}
            hitSlop={8}
            className="px-1.5 py-0.5 active:opacity-70"
          >
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              <T context="verb, removes every waiting comment">Clear</T>
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={{ borderTopWidth: StyleSheet.hairlineWidth }} className="border-border">
        {shown.map((entry, index) => (
          <BundleWaitingComment
            key={`${entry.mailId}:${entry.comment.id}`}
            entry={entry}
            divider={index > 0}
            canEdit={canEdit}
            onOpen={() => control.openRowComment(entry.mailId, entry.comment)}
            onRemove={() =>
              control.removeRowComments([{ mailId: entry.mailId, id: entry.comment.id }])
            }
          />
        ))}
      </View>

      {folds ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((current) => !current)}
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="min-h-[36px] justify-center border-border px-3.5 py-1.5 active:bg-subtle/70"
        >
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {expanded ? <T>Show fewer</T> : gt`+ ${{ count: hiddenCount }} more`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function BundleWaitingComment(props: {
  readonly entry: BundleCommentEntry;
  readonly divider: boolean;
  readonly canEdit: boolean;
  readonly onOpen: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { entry, divider, canEdit, onOpen, onRemove } = props;
  const textLabel = useMailTextCommentLabel(entry.comment, entry.messages);
  const place = mailCommentPlace(entry.messages, entry.comment);
  const placeText =
    textLabel ??
    (place.on === "words"
      ? place.title || entry.mailTitle
      : place.side === "mobile"
        ? gt`${{ position: place.position }} · ${{ title: place.title }} (Mobile)`
        : gt`${{ position: place.position }} · ${{ title: place.title }}`);
  const heading = `${entry.agent} · ${placeText}`;
  const headingDir = textDirection(heading);
  const textDir = textDirection(entry.comment.text);

  return (
    <View
      style={divider ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
      className={cn("flex-row items-center gap-2 px-3.5 py-2", divider && "border-border")}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${heading}: ${entry.comment.text}`}
        onPress={onOpen}
        className="min-h-[28px] min-w-0 flex-1 justify-center active:opacity-70"
      >
        <View className="min-w-0 flex-row items-baseline gap-2">
          <Text
            textRole="caption"
            numberOfLines={1}
            className="max-w-[52%] shrink-0 font-t3-medium text-foreground"
            style={headingDir ? { writingDirection: headingDir } : undefined}
          >
            {heading}
          </Text>
          <Text
            textRole="caption"
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
            style={textDir ? { writingDirection: textDir } : undefined}
          >
            {entry.comment.text}
          </Text>
        </View>
      </Pressable>
      {canEdit ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove comment on ${{ picture: heading }}`}
          onPress={onRemove}
          hitSlop={8}
          className="size-7 items-center justify-center rounded-full active:bg-subtle"
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
    </View>
  );
}

function BundleReplyFileTile(props: {
  readonly environmentId: MailBundleControl["environmentId"];
  readonly entry: BundleFileEntry;
  readonly onRemove: (() => void) | null;
}) {
  const { environmentId, entry, onRemove } = props;
  const isImage = mailFileShows(entry.file) === "image";
  const resource = {
    _tag: "mail-file",
    mailId: entry.mailId,
    sha256: entry.file.sha256,
  } as const;
  const asset = useImageAssetUrlState(environmentId, isImage ? resource : null);

  return (
    <BundleFileTile name={entry.file.name} agent={entry.agent} onRemove={onRemove}>
      {asset._tag === "Success" ? (
        <Image
          source={{
            uri: asset.url,
            cacheKey: assetImageCacheKey(environmentId, resource),
          }}
          contentFit="cover"
          cachePolicy="memory-disk"
          accessible={false}
          style={StyleSheet.absoluteFill}
        />
      ) : (
        <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
          {formatBytes(entry.file.bytes)}
        </Text>
      )}
    </BundleFileTile>
  );
}

function BundleFileTile(props: {
  readonly name: string;
  readonly agent: string;
  readonly onRemove: (() => void) | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <View className="relative h-18 w-20 items-center justify-center gap-0.5 overflow-hidden rounded-xl border border-border bg-screen px-1 pb-4">
      <SymbolView name="doc" size={16} tintColorClassName="accent-icon-muted" />
      <Text textRole="caption" numberOfLines={1} className="w-full text-center text-foreground">
        {props.name}
      </Text>
      {props.children}
      <View pointerEvents="none" className="absolute inset-x-0 bottom-0 bg-screen/90 px-1 py-0.5">
        <Text
          textRole="caption"
          numberOfLines={1}
          className="text-center font-t3-medium text-foreground-muted"
        >
          {props.agent}
        </Text>
      </View>
      {props.onRemove ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove ${{ name: props.name }} for ${{ agent: props.agent }}`}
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
