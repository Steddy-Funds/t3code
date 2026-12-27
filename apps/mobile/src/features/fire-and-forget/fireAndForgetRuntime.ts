import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react-native";
import { AppState } from "react-native";

import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";
import { uuidv4 } from "../../lib/uuid";
import { addFireQueueChangedListener } from "../../native/appIntents";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { environmentThreadShells } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import {
  latestThreadEnvironmentIds,
  promptLinkScratchEnvironmentId,
} from "../prompt-links/prompt-link-model";
import { voiceRouteAtom } from "../voice-input/voiceDestination";
import { sortFireQueueItems, type FireQueueItem } from "./fireQueueModel";
import {
  getFireAudioUri,
  loadFireQueueItems,
  persistFireAudioFile,
  removeFireQueueItem,
  saveFireQueueItem,
} from "./fireQueueStore";
import { transcribeFireAudio } from "./fireTranscriber";

export interface FireToastNotice {
  readonly id: string;
  readonly message: string;
  readonly description?: string;
  readonly deepLink?: string;
  readonly tone?: "default" | "success" | "warning" | "danger";
}

export const fireQueueItemsAtom = Atom.make<ReadonlyArray<FireQueueItem>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fire-and-forget:queue"),
);

export const fireRecorderOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fire-and-forget:recorder-open"),
);

export const fireToastAtom = Atom.make<FireToastNotice | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fire-and-forget:toast"),
);

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let draining = false;
let drainRequested = false;

export function showFireToast(notice: Omit<FireToastNotice, "id">, durationMs = 4500): void {
  if (toastTimer !== null) clearTimeout(toastTimer);
  const next: FireToastNotice = { ...notice, id: uuidv4() };
  appAtomRegistry.set(fireToastAtom, next);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (appAtomRegistry.get(fireToastAtom)?.id === next.id) {
      appAtomRegistry.set(fireToastAtom, null);
    }
  }, durationMs);
}

export function dismissFireToast(): void {
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  appAtomRegistry.set(fireToastAtom, null);
}

export function openFireVoiceRecorder(): void {
  appAtomRegistry.set(fireRecorderOpenAtom, true);
}

export function closeFireVoiceRecorder(): void {
  appAtomRegistry.set(fireRecorderOpenAtom, false);
}

export function pickFireTargetEnvironmentId(): EnvironmentId | null {
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const scratchEnvs = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .filter(
      (environment) =>
        environment.connectionState === "connected" &&
        readEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope) &&
        availableScratchWorkspaceRoot(
          environment.connectionState,
          serverConfigs.get(environment.environmentId),
        ) !== null,
    )
    .map((environment) => environment.environmentId);
  if (scratchEnvs.length === 0) return null;
  return promptLinkScratchEnvironmentId(
    latestThreadEnvironmentIds(appAtomRegistry.get(environmentThreadShells.threadShellsAtom)),
    scratchEnvs,
  );
}

function updateItemInAtom(updated: FireQueueItem): void {
  const current = appAtomRegistry.get(fireQueueItemsAtom);
  const next = sortFireQueueItems([
    ...current.filter((candidate) => candidate.id !== updated.id),
    updated,
  ]);
  appAtomRegistry.set(fireQueueItemsAtom, next);
}

function removeItemFromAtom(id: string): void {
  appAtomRegistry.set(
    fireQueueItemsAtom,
    appAtomRegistry.get(fireQueueItemsAtom).filter((candidate) => candidate.id !== id),
  );
}

export async function reloadFireQueueFromDisk(): Promise<ReadonlyArray<FireQueueItem>> {
  const diskItems = await loadFireQueueItems();
  const current = appAtomRegistry.get(fireQueueItemsAtom);
  const activeStatuses = new Map(
    current
      .filter((item) => item.status === "transcribing" || item.status === "sending")
      .map((item) => [item.id, item.status] as const),
  );
  const merged = sortFireQueueItems(
    diskItems.map((item) => {
      const liveStatus = activeStatuses.get(item.id);
      return liveStatus ? { ...item, status: liveStatus } : item;
    }),
  );
  appAtomRegistry.set(fireQueueItemsAtom, merged);
  return merged;
}

export async function enqueueFireVoiceNote(input: {
  readonly recordingUri: string;
  readonly durationMs: number;
}): Promise<FireQueueItem> {
  const id = uuidv4();
  const audioFileName = await persistFireAudioFile(id, input.recordingUri);
  const item: FireQueueItem = {
    id,
    commandId: `fire:${id}`,
    threadId: uuidv4(),
    messageId: uuidv4(),
    firedAt: new Date().toISOString(),
    source: "voice-note",
    status: "pending",
    audioFileName,
    durationMs: input.durationMs,
  };
  await saveFireQueueItem(item);
  updateItemInAtom(item);
  const online = pickFireTargetEnvironmentId() !== null;
  const m = await getMessages();
  showFireToast({
    message: online ? m(msg("Voice note queued")) : m(msg("Saved voice note offline")),
    description: online
      ? m(msg("Transcribing with best model and sending."))
      : m(msg("Stored on device. Will send when back online.")),
    tone: online ? "default" : "warning",
  });
  void drainFireQueue();
  return item;
}

export async function enqueueFireTextNote(text: string): Promise<FireQueueItem | null> {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const id = uuidv4();
  const item: FireQueueItem = {
    id,
    commandId: `fire:${id}`,
    threadId: uuidv4(),
    messageId: uuidv4(),
    firedAt: new Date().toISOString(),
    source: "in-app",
    status: "pending",
    text: trimmed,
  };
  await saveFireQueueItem(item);
  updateItemInAtom(item);
  const online = pickFireTargetEnvironmentId() !== null;
  const m = await getMessages();
  showFireToast({
    message: online ? m(msg("Sending note")) : m(msg("Saved note offline")),
    description: online
      ? m(msg("Starting a new task in the background."))
      : m(msg("Stored on device. Will send when back online.")),
    tone: online ? "default" : "warning",
  });
  void drainFireQueue();
  return item;
}

export async function retryFireQueueItem(id: string): Promise<void> {
  const existing = appAtomRegistry.get(fireQueueItemsAtom).find((item) => item.id === id);
  if (!existing) return;
  const reset: FireQueueItem = {
    ...existing,
    status: "pending",
    error: undefined,
  };
  await saveFireQueueItem(reset);
  updateItemInAtom(reset);
  void drainFireQueue();
}

export async function deleteFireQueueItem(id: string): Promise<void> {
  const existing = appAtomRegistry.get(fireQueueItemsAtom).find((item) => item.id === id);
  removeItemFromAtom(id);
  if (existing) {
    await removeFireQueueItem(existing);
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return String(error);
}

async function processSingleItem(
  item: FireQueueItem,
  environmentId: EnvironmentId,
): Promise<boolean> {
  const m = await getMessages();
  let working = item;

  // Step 1: transcribe high-quality audio with the best available speech model.
  if (!working.text && working.audioFileName) {
    const audioUri = await getFireAudioUri(working.audioFileName);
    if (!audioUri) {
      const failed: FireQueueItem = {
        ...working,
        status: "failed",
        error: m(msg("Audio file is missing on device.")),
      };
      await saveFireQueueItem(failed);
      updateItemInAtom(failed);
      return true;
    }

    updateItemInAtom({ ...working, status: "transcribing", error: undefined });
    try {
      const transcribed = await transcribeFireAudio(audioUri, environmentId);
      if (transcribed.text.length === 0) {
        const failed: FireQueueItem = {
          ...working,
          status: "failed",
          error: m(msg("No speech detected in recording.")),
        };
        await saveFireQueueItem(failed);
        updateItemInAtom(failed);
        return true;
      }
      working = {
        ...working,
        text: transcribed.text,
        transcriptionModel: transcribed.modelLabel,
        status: "pending",
        error: undefined,
      };
      await saveFireQueueItem(working);
      updateItemInAtom(working);
    } catch (error) {
      // If we dropped offline mid-transcription, leave pending to retry on reconnect.
      if (pickFireTargetEnvironmentId() === null) {
        updateItemInAtom({ ...working, status: "pending" });
        return false;
      }
      const failed: FireQueueItem = {
        ...working,
        status: "failed",
        error: errorMessage(error),
      };
      await saveFireQueueItem(failed);
      updateItemInAtom(failed);
      return true;
    }
  }

  const finalText = working.text?.trim() ?? "";
  if (!finalText) {
    await removeFireQueueItem(working);
    removeItemFromAtom(working.id);
    return true;
  }

  // Step 2: open scratch project on target environment and enqueue into T3's durable thread outbox.
  updateItemInAtom({ ...working, status: "sending", error: undefined });
  const scratchResult = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (scratchResult._tag === "Failure") {
    if (isAtomCommandInterrupted(scratchResult) || pickFireTargetEnvironmentId() === null) {
      updateItemInAtom({ ...working, status: "pending" });
      return false;
    }
    const err = squashAtomCommandFailure(scratchResult);
    const failed: FireQueueItem = {
      ...working,
      status: "failed",
      error: errorMessage(err),
    };
    await saveFireQueueItem(failed);
    updateItemInAtom(failed);
    return true;
  }

  const project = scratchResult.value;
  const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  const modelSelection = resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection: null,
    stickySelection: null,
    modelOptions: buildModelOptions(serverConfig, null, undefined, project.id),
  });

  if (!modelSelection) {
    const failed: FireQueueItem = {
      ...working,
      status: "failed",
      error: m(msg("No available model on connected environment.")),
    };
    await saveFireQueueItem(failed);
    updateItemInAtom(failed);
    return true;
  }

  const threadId = ThreadId.make(working.threadId);
  const messageId = MessageId.make(working.messageId);
  const commandId = CommandId.make(working.commandId);

  try {
    await enqueueThreadOutboxMessage({
      environmentId,
      threadId,
      messageId,
      commandId,
      text: finalText,
      attachments: [],
      modelSelection,
      runtimeMode: serverConfig?.settings?.defaultRuntimeMode ?? DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      restoreToDraft: false,
      creation: {
        projectId: project.id,
        projectTitle: project.title,
        projectCwd: project.workspaceRoot,
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
      },
      createdAt: working.firedAt,
    });
  } catch (error) {
    updateItemInAtom({ ...working, status: "pending" });
    console.warn("[fire-and-forget] failed to hand item to thread outbox", error);
    return false;
  }

  await removeFireQueueItem(working);
  removeItemFromAtom(working.id);
  showFireToast({
    message: m(msg("Sent to Akiva Bot")),
    description: finalText.length > 72 ? `${finalText.slice(0, 72)}…` : finalText,
    deepLink: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
    tone: "success",
  });
  return true;
}

export async function drainFireQueue(): Promise<void> {
  if (draining) {
    drainRequested = true;
    return;
  }
  draining = true;
  try {
    do {
      drainRequested = false;
      const items = appAtomRegistry.get(fireQueueItemsAtom);
      const pending = items.filter((item) => item.status === "pending");
      if (pending.length === 0) break;
      const environmentId = pickFireTargetEnvironmentId();
      if (environmentId === null) break;
      for (const item of pending) {
        const currentEnvId = pickFireTargetEnvironmentId();
        if (currentEnvId === null) break;
        const shouldContinue = await processSingleItem(item, currentEnvId);
        if (!shouldContinue) break;
      }
    } while (drainRequested);
  } finally {
    draining = false;
  }
}

export function installFireAndForgetRuntime(): () => void {
  const syncAndDrain = () => {
    void reloadFireQueueFromDisk().then((items) => {
      if (items.some((item) => item.status === "pending")) {
        void drainFireQueue();
      }
    });
  };

  syncAndDrain();

  const removeNativeListener = addFireQueueChangedListener(syncAndDrain);
  const appStateSub = AppState.addEventListener("change", (state) => {
    if (state === "active") syncAndDrain();
  });
  const unsubEnvs = appAtomRegistry.subscribe(workspaceConnections.environmentsAtom, () => {
    void drainFireQueue();
  });
  const unsubConfigs = appAtomRegistry.subscribe(environmentServerConfigsAtom, () => {
    void drainFireQueue();
  });
  const unsubVoice = appAtomRegistry.subscribe(voiceRouteAtom, () => {
    void drainFireQueue();
  });

  return () => {
    removeNativeListener();
    appStateSub.remove();
    unsubEnvs();
    unsubConfigs();
    unsubVoice();
  };
}
