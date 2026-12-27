import { StackActions, useFocusEffect, useRoute } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useRef } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { selectedIssueKeyOf } from "../issues/issueParams";
import { appAtomRegistry } from "../../state/atom-registry";
import { useGlobalVoiceInput, voiceInputAvailableAtom } from "./VoiceInputProvider";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "./voiceDestination";
import {
  createVoiceInputTarget,
  type VoiceInputTarget,
  voiceStateForOwner,
} from "./voiceInputSession";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export interface VoiceInputPersistentDraft {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => boolean | void;
  readonly open?: () => void;
}

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly group?: string | null;
  readonly endsOnLeave?: boolean;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly readResetGeneration?: () => number;
  readonly persistentDraft?: VoiceInputPersistentDraft;
  readonly selection: ComposerEditorSelection;
  readonly readSelection?: () => ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly recordingHandler?: VoiceInputTarget["recordingHandler"];
  readonly onReveal?: () => void;
  readonly onLeftBeforeSending?: (areWordsKept: boolean) => void;
  readonly onChangeDraftMessage: (
    value: string,
    selection: ComposerEditorSelection,
  ) => boolean | void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const global = useGlobalVoiceInput();
  const { session } = global;
  const route = useRoute();
  const latestInput = useRef(input);
  // oxlint-disable-next-line react/refs -- Transcription finishes asynchronously and must reach the composer's current selection setter, not the one captured at start.
  latestInput.current = input;
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount so async transcription results skip a composer that has unmounted
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      const ownerKey = input.ownerKey;
      if (!ownerKey || input.hidden) return;
      session.setOwnerFocused(ownerKey, true);
      const unreveal =
        input.group != null
          ? session.registerFieldRevealer(ownerKey, () => latestInput.current.onReveal?.())
          : undefined;
      return () => {
        unreveal?.();
        session.setOwnerFocused(ownerKey, false);
      };
    }, [input.group, input.hidden, input.ownerKey, session]),
  );

  const wasDisabledRef = useRef(input.disabled === true);
  useFocusEffect(
    useCallback(() => {
      const wasDisabled = wasDisabledRef.current;
      const nowDisabled = input.disabled === true;
      wasDisabledRef.current = nowDisabled;
      if (!wasDisabled && nowDisabled && input.endsOnLeave === true && input.ownerKey !== null) {
        if (input.group != null) session.withdrawGroupSend(input.group);
        session.endActiveRecording(input.ownerKey);
      }
    }, [input.disabled, input.endsOnLeave, input.group, input.ownerKey, session]),
  );

  const start = useCallback(() => {
    const captured = latestInput.current;
    const { ownerKey } = captured;
    if (
      !mounted.current ||
      !ownerKey ||
      ownerKey !== input.ownerKey ||
      captured.disabled ||
      captured.hidden ||
      !session.getSnapshot().focusedOwners.has(ownerKey)
    )
      return;
    const ownsDraft = () => {
      const current = latestInput.current;
      return (
        mounted.current &&
        current.ownerKey === ownerKey &&
        !(
          current.disabled === true &&
          current.endsOnLeave === true &&
          current.persistentDraft !== undefined
        )
      );
    };
    const readText = () => {
      if (ownsDraft()) return latestInput.current.readDraftMessage();
      return captured.persistentDraft
        ? captured.persistentDraft.readStoredText()
        : captured.readDraftMessage();
    };
    void session.start({
      ...createVoiceInputTarget(
        ownerKey,
        readText,
        (text, selection) => {
          if (ownsDraft()) {
            const kept = latestInput.current.onChangeDraftMessage(text, selection);
            if (kept !== false) latestInput.current.onChangeSelection(selection);
            return kept;
          }
          if (captured.persistentDraft) return captured.persistentDraft.commitStoredText(text);
          return captured.onChangeDraftMessage(text, selection);
        },
        () => {
          if (ownsDraft()) {
            return latestInput.current.readSelection?.() ?? latestInput.current.selection;
          }
          if (captured.persistentDraft) {
            const stored = captured.persistentDraft.readStoredText();
            const end = stored?.length ?? 0;
            return { start: end, end };
          }
          return captured.readSelection?.() ?? captured.selection;
        },
      ),
      group: captured.group ?? null,
      endsOnLeave: captured.endsOnLeave,
      readResetGeneration: captured.readResetGeneration,
      waitForDraft: captured.waitForDraft,
      label: captured.label,
      recordingHandler: captured.recordingHandler ?? null,
      open:
        captured.persistentDraft?.open ??
        (() => {
          // The inspector's private stack can still report its thread after the pane closes.
          const root = rootNavigationRef.getRootState();
          if (!root) return;
          const { routes, index } = root;
          // Reopening a recording creates a new route key. Sidebar selection can also reuse
          // the old key for another thread, so match the draft before popping to it.
          const at = routes.findLastIndex((entry) => {
            if (entry.key === route.key && (entry.params === route.params || ownsDraft()))
              return true;
            if (entry.name === "Issue" && route.name === "Issue") {
              const key = selectedIssueKeyOf(route.params);
              return key !== null && selectedIssueKeyOf(entry.params) === key;
            }
            if (entry.name !== "Thread" || route.name !== "Thread") return false;
            const current = entry.params as ReactNavigation.RootParamList["Thread"];
            const original = route.params as ReactNavigation.RootParamList["Thread"];
            if (isNewTaskDraftKey(ownerKey)) return current?.draft?.draftId === ownerKey;
            return (
              original?.threadId !== undefined &&
              current?.threadId === original.threadId &&
              current.environmentId === original.environmentId
            );
          });
          if (at !== -1) {
            if (at !== index) rootNavigationRef.dispatch(StackActions.pop(index - at));
            return;
          }
          // Project picker routes create a new draft unless we reopen the one they created.
          const params =
            route.name === "Thread" && isNewTaskDraftKey(ownerKey)
              ? { draft: { draftId: ownerKey } }
              : route.params;
          rootNavigationRef.dispatch(StackActions.push(route.name, params));
        }),
    });
  }, [input.ownerKey, route.key, route.name, route.params, session]);
  const owns = global.ownerKey === input.ownerKey;
  const queuedNext = input.ownerKey !== null && global.nextOwnerKey === input.ownerKey;
  const globalNote = !global.ownerFocused && global.state.errorCode === "no-speech";
  const rawState = voiceStateForOwner(global, input.ownerKey);
  const state = owns && globalNote ? IDLE_STATE : rawState;
  const isBusy = voiceInputBlocksSubmission(state);
  const isSiblingBusy =
    !owns && !queuedNext && input.group != null && global.group === input.group && global.isBusy;
  const isBusyElsewhere = !owns && !queuedNext && !isSiblingBusy && global.isBusy;
  const groupBusy = isBusy || isSiblingBusy;
  const groupPreparing = (owns || isSiblingBusy) && global.state.phase === "preparing";
  const sendPending =
    global.pendingSendOwnerKey !== null &&
    (global.pendingSendOwnerKey === input.ownerKey ||
      (input.group != null && global.group === input.group));
  const isAvailable =
    isBusy ||
    ((global.isAvailable || !!input.recordingHandler) &&
      !isBusyElsewhere &&
      !(isSiblingBusy && global.pendingSendOwnerKey !== null));
  const micVisible =
    isAvailable && !isBusy && input.ownerKey !== null && !input.hidden && !input.recordingHandler;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useFocusEffect(
    useCallback(() => {
      if (micVisible && prewarmConnection) {
        prewarmVoiceDestination(prewarmConnection, () =>
          appAtomRegistry.get(voiceInputAvailableAtom),
        );
      }
    }, [micVisible, prewarmConnection]),
  );
  const cancel = useCallback(() => {
    if (queuedNext && input.ownerKey !== null) {
      session.cancel(input.ownerKey);
      return;
    }
    if (owns) global.cancel();
  }, [global, input.ownerKey, owns, queuedNext, session]);
  const submitAfterDictation = (send: () => void) => {
    if (latestInput.current.disabled || groupPreparing) return;
    const group = latestInput.current.group ?? null;
    if (session.hasPendingSend(group, latestInput.current.ownerKey)) return;
    if (group !== null && session.revealRecordingToRetry(group)) return;
    if (group !== null && groupBusy) {
      const onLeft = latestInput.current.onLeftBeforeSending;
      session.queueGroupSend(group, send, onLeft);
      return;
    }
    send();
  };
  return {
    dictationEdit: session.dictationEditFor(input.ownerKey),
    isAvailable,
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    draftHadText: owns && global.draftHadText,
    rawAudio: owns && global.rawAudio,
    isBusy,
    groupBusy,
    groupPreparing,
    freezesEditor:
      isBusy && (!input.readResetGeneration || sendPending || input.endsOnLeave === true),
    canApplySuggestion: () =>
      !latestInput.current.disabled &&
      latestInput.current.ownerKey === input.ownerKey &&
      session.getSnapshot().pendingSendOwnerKey !== input.ownerKey,
    blocksSubmission: isBusy,
    start,
    stop: global.stop,
    cancel,
    discard: useCallback(() => session.cancel(input.ownerKey), [session, input.ownerKey]),
    sendPending,
    submitAfterDictation,
    /** Finishes dictation and calls `send` once the transcript is in the draft. */
    queueSend: (send: () => void) =>
      input.ownerKey !== null && session.queueSend(input.ownerKey, send),
  };
}
