import { signFireInput } from "@t3tools/client-runtime/operations";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  createEnvironmentCommand,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type EnvironmentId,
  type FireInput,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react-native";
import { AppState } from "react-native";

import {
  readMobileNetworkState,
  triggerBackgroundConnectionWakeup,
} from "../../connection/platform";
import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";
import { SerializedAsyncQueue } from "../../lib/serialized-async-queue";
import { uuidv4 } from "../../lib/uuid";
import { addFireQueueChangedListener, notifyFireItemSettled } from "../../native/appIntents";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { workspaceConnections } from "../../state/workspace";
import { voiceRouteAtom } from "../voice-input/voiceDestination";
import {
  createFireBackgroundSettlementCoordinator,
  fireDeliverySettlementOutcome,
  type FireBackgroundSettlementCoordinator,
} from "./fireBackgroundSettlement";
import { fireTargetsAtom, pickFireTarget, sendFire } from "./fireEnvironment";
import {
  dismissFireLiveActivity,
  finishFireLiveActivity,
  startOrUpdateFireLiveActivity,
} from "./fireLiveActivity";
import {
  fireSubmission,
  fireQueueFailure,
  fireTargetStatus,
  fireWaitReason,
  formatFireDuration,
  sortFireQueueItems,
  type FireQueueItem,
  type FireQueueTarget,
} from "./fireQueueModel";
import {
  getFireAudioUri,
  loadFireQueueItems,
  saveFireRecording,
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

export const pendingFireResultsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fire-and-forget:results"),
);

export function dismissFireResult(ref: ScopedThreadRef) {
  appAtomRegistry.update(pendingFireResultsAtom, (refs) => refs.filter((entry) => entry !== ref));
}

export const fireToastAtom = Atom.make<FireToastNotice | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fire-and-forget:toast"),
);

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let draining = false;
let drainRequested = false;
let activeBackgroundSettlement: FireBackgroundSettlementCoordinator | null = null;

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

const queueFiles = new SerializedAsyncQueue();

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

function saveItem(item: FireQueueItem) {
  return queueFiles.run(async () => {
    await saveFireQueueItem(item);
    updateItemInAtom(item);
  });
}

function removeItem(item: FireQueueItem) {
  return queueFiles.run(async () => {
    await removeFireQueueItem(item);
    removeItemFromAtom(item.id);
  });
}

export function reloadFireQueueFromDisk(): Promise<ReadonlyArray<FireQueueItem>> {
  return queueFiles.run(async () => {
    const diskItems = await loadFireQueueItems();
    const liveItems = appAtomRegistry.get(fireQueueItemsAtom);
    const known = new Set(liveItems.map((item) => item.id));
    const added = diskItems.filter((item) => !known.has(item.id));
    if (added.length === 0) return liveItems;
    const merged = sortFireQueueItems([...liveItems, ...added]);
    appAtomRegistry.set(fireQueueItemsAtom, merged);
    return merged;
  });
}

async function showQueuedNote(recorded: boolean) {
  const m = await getMessages();
  const status = fireTargetStatus(appAtomRegistry.get(fireTargetsAtom));
  if (status === "offline") {
    showFireToast({
      message: recorded ? m(msg("Saved voice note offline")) : m(msg("Saved note offline")),
      description: m(msg("Stored on device. Will send when back online.")),
      tone: "warning",
    });
  } else if (status === "ready") {
    showFireToast({
      message: recorded ? m(msg("Voice note queued")) : m(msg("Sending note")),
      description: recorded ? m(msg("Transcribing with the best available model.")) : undefined,
    });
  } else {
    showFireToast({
      message: recorded ? m(msg("Voice note queued")) : m(msg("Note queued")),
      description: fireWaitReason(status, m),
      tone: status === "unavailable" ? "warning" : "default",
    });
  }
}

export async function enqueueFireVoiceNote(input: {
  readonly recordingUri: string;
  readonly durationMs: number;
}): Promise<FireQueueItem> {
  const id = uuidv4();
  const recording: FireQueueItem = {
    id,
    commandId: `fire:${id}`,
    threadId: uuidv4(),
    messageId: uuidv4(),
    firedAt: new Date().toISOString(),
    source: "voice-note",
    status: "pending",
    durationMs: input.durationMs,
  };
  const item = await queueFiles.run(async () => {
    const saved = await saveFireRecording(recording, input.recordingUri);
    updateItemInAtom(saved);
    return saved;
  });
  await showQueuedNote(true);
  if (!pickFireTarget(item.target) && !hasActiveFireQueueItem()) {
    const m = await getMessages();
    finishFireLiveActivity(
      {
        phase: "queued",
        title: m(msg("Saved on device")),
        subtitle: m(msg("Will send when back online")),
      },
      3,
    );
  }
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
  await saveItem(item);
  await showQueuedNote(false);
  void drainFireQueue();
  return item;
}

function queuedItem(id: string) {
  return appAtomRegistry.get(fireQueueItemsAtom).find((item) => item.id === id);
}

function hasActiveFireQueueItem(): boolean {
  return appAtomRegistry
    .get(fireQueueItemsAtom)
    .some((candidate) => candidate.status === "transcribing" || candidate.status === "sending");
}

export async function retryFireQueueItem(id: string): Promise<void> {
  await queueFiles.run(async () => {
    const item = queuedItem(id);
    if (item?.status !== "failed") return;
    const reset: FireQueueItem = { ...item, status: "pending", error: undefined };
    await saveFireQueueItem(reset);
    updateItemInAtom(reset);
  });
  await drainFireQueue();
}

export function canDeleteFireItem(item: FireQueueItem) {
  return item.status === "failed" || item.status === "pending";
}

export async function deleteFireQueueItem(id: string): Promise<void> {
  await queueFiles.run(async () => {
    const item = queuedItem(id);
    if (!item || !canDeleteFireItem(item)) return;
    removeItemFromAtom(id);
    try {
      await removeFireQueueItem(item);
      activeBackgroundSettlement?.settle(id, "cancelled");
      if (!hasActiveFireQueueItem()) {
        dismissFireLiveActivity();
      }
    } catch (error) {
      updateItemInAtom(item);
      throw error;
    }
  });
}

async function sendToScratch(environmentId: EnvironmentId, input: FireInput) {
  const scratch = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (scratch._tag === "Failure") {
    if (isAtomCommandOutcomeUnknown(scratch)) return false;
    throw squashAtomCommandFailure(scratch);
  }
  const project = scratch.value;
  const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  const modelSelection = resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection: null,
    stickySelection: null,
    modelOptions: buildModelOptions(serverConfig, null, undefined, project.id),
  });
  if (!modelSelection) {
    const m = await getMessages();
    throw new Error(m(msg("No model is available on this machine.")));
  }

  await enqueueThreadOutboxMessage({
    environmentId,
    threadId: input.threadId,
    messageId: input.messageId,
    commandId: input.commandId,
    text: input.text,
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
    createdAt: input.firedAt,
  });
  return true;
}

const signFire = createEnvironmentCommand(connectionAtomRuntime, {
  label: "mobile:fire-and-forget:sign",
  execute: signFireInput,
});

async function sendNote(target: FireQueueTarget, input: FireInput) {
  const { environmentId } = target;
  if (target.method === "scratch") return sendToScratch(environmentId, input);
  const result = await runAtomCommand(
    appAtomRegistry,
    signFire,
    { environmentId, input },
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const sent = await runAtomCommand(
    appAtomRegistry,
    sendFire,
    { environmentId, input: result.value },
    { reportFailure: false },
  );
  if (sent._tag === "Failure") {
    if (isAtomCommandOutcomeUnknown(sent)) return false;
    throw squashAtomCommandFailure(sent);
  }
  return sent.value.threadId === input.threadId;
}

async function processSingleItem(item: FireQueueItem, initial: FireQueueTarget) {
  let working = item;
  updateItemInAtom({ ...item, status: item.text ? "sending" : "transcribing" });
  activeBackgroundSettlement?.markProcessing(item.id);
  const m = await getMessages();
  try {
    if (!item.text && item.audioFileName) {
      startOrUpdateFireLiveActivity({
        phase: "transcribing",
        title: m(msg("Transcribing voice note")),
        durationLabel: item.durationMs ? formatFireDuration(item.durationMs) : undefined,
      });
      const audioUri = await getFireAudioUri(item.audioFileName);
      if (!audioUri) throw new Error(m(msg("The recording is missing from this device.")));
      const transcription = await transcribeFireAudio(audioUri, initial.environmentId);
      working = {
        ...item,
        text: transcription.text,
        transcriptionModel: transcription.modelLabel,
      };
    }
    const text = working.text?.trim();
    if (!text) throw new Error(m(msg("No speech detected in recording.")));
    const target = pickFireTarget(working.target);
    if (!target) {
      await saveItem(working);
      activeBackgroundSettlement?.requeue(working.id);
      finishFireLiveActivity(
        {
          phase: "queued",
          title: m(msg("Saved on device")),
          subtitle: m(msg("Will send when back online")),
        },
        3,
      );
      return;
    }

    const { sending, input } = fireSubmission(working, target, text);
    await saveItem(sending);
    working = sending;
    startOrUpdateFireLiveActivity({
      phase: "sending",
      title: m(msg("Sending note")),
      durationLabel: working.durationMs ? formatFireDuration(working.durationMs) : undefined,
      transcriptPreview: text,
    });
    if (!(await sendNote(target, input))) {
      updateItemInAtom({ ...working, status: "pending" });
      activeBackgroundSettlement?.requeue(working.id);
      finishFireLiveActivity(
        {
          phase: "queued",
          title: m(msg("Saved on device")),
          subtitle: m(msg("Will send when back online")),
        },
        3,
      );
      return;
    }

    await removeItem(working);
    activeBackgroundSettlement?.settle(working.id, fireDeliverySettlementOutcome(target));
    if (target.method === "fire.send") {
      finishFireLiveActivity(
        {
          phase: "sent",
          title: m(msg("Sent to agent")),
          durationLabel: working.durationMs ? formatFireDuration(working.durationMs) : undefined,
          transcriptPreview: text,
          deepLink: `t3code://threads/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(input.threadId)}`,
        },
        4,
      );
      appAtomRegistry.update(pendingFireResultsAtom, (refs) => [
        ...refs,
        { environmentId: target.environmentId, threadId: input.threadId },
      ]);
    } else {
      finishFireLiveActivity(
        {
          phase: "queued",
          title: m(msg("Queued on device")),
          subtitle: m(msg("Waiting to deliver")),
          transcriptPreview: text,
        },
        3,
      );
      const machine = appAtomRegistry
        .get(workspaceConnections.environmentsAtom)
        .find(({ environmentId }) => environmentId === target.environmentId)?.environmentLabel;
      showFireToast({
        message: machine ? m(msg`Note queued on ${{ machine }}`) : m(msg("Note queued")),
        description: text.length > 72 ? `${text.slice(0, 72)}…` : text,
        deepLink: `/threads/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(input.threadId)}`,
      });
    }
  } catch (error) {
    const failed = fireQueueFailure(
      working,
      error,
      pickFireTarget(working.target ?? initial) !== null,
      m,
    );
    if (failed.status === "pending") {
      updateItemInAtom(failed);
      activeBackgroundSettlement?.requeue(working.id);
      finishFireLiveActivity(
        {
          phase: "queued",
          title: m(msg("Saved on device")),
          subtitle: m(msg("Will send when back online")),
        },
        3,
      );
    } else {
      await saveItem(failed).catch(() => updateItemInAtom(failed));
      activeBackgroundSettlement?.settle(working.id, "failed");
      finishFireLiveActivity(
        {
          phase: "failed",
          title: m(msg("Could not send note")),
          subtitle: failed.error,
        },
        5,
      );
    }
  }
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
      for (const { id } of appAtomRegistry.get(fireQueueItemsAtom)) {
        const item = queuedItem(id);
        if (item?.status !== "pending") continue;
        const target = pickFireTarget(item.target);
        if (target) await processSingleItem(item, target);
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

  activeBackgroundSettlement?.dispose();
  const backgroundSettlement = createFireBackgroundSettlementCoordinator({
    getAppState: () => AppState.currentState,
    wakeConnection: triggerBackgroundConnectionWakeup,
    getNetworkState: readMobileNetworkState,
    reloadQueue: reloadFireQueueFromDisk,
    getQueuedItem: queuedItem,
    getTargetStatus: (pinned) => fireTargetStatus(appAtomRegistry.get(fireTargetsAtom), pinned),
    drainQueue: () => {
      void drainFireQueue();
    },
    notifySettled: notifyFireItemSettled,
  });
  activeBackgroundSettlement = backgroundSettlement;

  syncAndDrain();

  const removeNativeListener = addFireQueueChangedListener((event) => {
    backgroundSettlement.onQueueChanged(event);
  });
  const appStateSub = AppState.addEventListener("change", (state) => {
    if (state === "active") syncAndDrain();
  });
  const unsubTargets = appAtomRegistry.subscribe(fireTargetsAtom, () => {
    if (!backgroundSettlement.onTargetsChanged()) {
      void drainFireQueue();
    }
  });
  const unsubVoice = appAtomRegistry.subscribe(voiceRouteAtom, () => {
    void drainFireQueue();
  });

  return () => {
    backgroundSettlement.dispose();
    if (activeBackgroundSettlement === backgroundSettlement) {
      activeBackgroundSettlement = null;
    }
    removeNativeListener();
    appStateSub.remove();
    unsubTargets();
    unsubVoice();
  };
}
