import { RegistryContext } from "@effect/atom-react";
import * as runtimeState from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import { AudioModule } from "expo-audio";
import * as ExpoAudio from "expo-audio";
import { File } from "expo-file-system";
import * as ExpoWidgets from "expo-widgets";
import type { LiveActivityComponent, LiveActivityEnvironment } from "expo-widgets";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AppState } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as modelOptions from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import * as threadOutbox from "../../state/thread-outbox";
import { emitStandInWidgetInteraction } from "../../testing/native";
import FireVoiceActivity, {
  type FireVoiceActivityPhase,
  type FireVoiceActivityProps,
} from "../../widgets/FireVoiceActivity";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { FireAndForgetHost } from "./FireAndForgetHost";
import {
  closeFireVoiceRecorder,
  deleteFireQueueItem,
  dismissFireToast,
  drainFireQueue,
  enqueueFireVoiceNote,
  fireQueueItemsAtom,
  fireRecorderOpenAtom,
  openFireVoiceRecorder,
  pendingFireResultsAtom,
} from "./fireAndForgetRuntime";
import * as fireEnvironment from "./fireEnvironment";
import * as fireLiveActivityFallback from "./fireLiveActivity";
import {
  addFireLiveActivityInteractionListener,
  claimFireRecordingLiveActivity,
  dismissFireLiveActivity,
  finishFireLiveActivity,
  startOrUpdateFireLiveActivity,
} from "./fireLiveActivity.ios";
import type { FireQueueItem } from "./fireQueueModel";
import * as fireQueueStore from "./fireQueueStore";
import * as fireTranscriber from "./fireTranscriber";

const FIXED_NOW = Date.parse("2026-12-27T20:00:00.000Z");

const DARK_ENVIRONMENT: LiveActivityEnvironment = {
  colorScheme: "dark",
  widgetRenderingMode: "fullColor",
  isLiquidGlassAvailable: true,
  isLuminanceReduced: false,
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
};

function collectStrings(node: unknown, out: Array<string> = []): Array<string> {
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, out);
    return out;
  }
  if (typeof node === "object" && node !== null && "props" in node) {
    const props = (node as { readonly props?: Record<string, unknown> }).props;
    if (props) {
      if (typeof props.systemName === "string") out.push(`sf:${props.systemName}`);
      if (props.date instanceof Date && typeof props.dateStyle === "string") {
        out.push(`date:${props.dateStyle}:${props.date.getTime()}`);
      }
      if (typeof props.target === "string") {
        const parts = [`btn:${props.target}`];
        if (typeof props.label === "string") parts.push(`label=${props.label}`);
        if (typeof props.role === "string") parts.push(`role=${props.role}`);
        if (typeof props.systemImage === "string") parts.push(`img=${props.systemImage}`);
        out.push(parts.join("|"));
      }
      if (Array.isArray(props.modifiers)) {
        for (const modifier of props.modifiers) {
          if (
            typeof modifier === "object" &&
            modifier !== null &&
            "type" in modifier &&
            modifier.type === "widgetURL" &&
            "url" in modifier &&
            typeof modifier.url === "string"
          ) {
            out.push(`url:${modifier.url}`);
          }
        }
      }
      collectStrings(props.children, out);
    }
  }
  return out;
}

afterEach(async () => {
  vi.restoreAllMocks();
  dismissFireLiveActivity();
  await flushMicrotasks();
  vi.useRealTimers();
});

describe("fireLiveActivity.ios", () => {
  it("starts a new FireVoiceActivity when none is active and reuses it on updates", async () => {
    const startSpy = vi.spyOn(FireVoiceActivity, "start");

    const recordingProps: FireVoiceActivityProps = {
      phase: "recording",
      title: "Recording voice note",
      durationLabel: "0:03",
    };
    startOrUpdateFireLiveActivity(recordingProps);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(recordingProps);
    const [active] = FireVoiceActivity.getInstances();
    expect(active).toBeDefined();

    const updateSpy = vi.spyOn(active!, "update");
    const transcribingProps: FireVoiceActivityProps = {
      phase: "transcribing",
      title: "Transcribing voice note",
      durationLabel: "0:12",
      subtitle: "Best available model",
    };
    startOrUpdateFireLiveActivity(transcribingProps);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(transcribingProps);

    await flushMicrotasks();
    expect(FireVoiceActivity.getInstances()).toHaveLength(1);
  });

  it("cleans up duplicate instances when updating", async () => {
    const first = FireVoiceActivity.start({ phase: "recording", title: "Recording" });
    const duplicate = FireVoiceActivity.start({ phase: "recording", title: "Duplicate" });
    const firstUpdate = vi.spyOn(first, "update");
    const duplicateEnd = vi.spyOn(duplicate, "end");

    const nextProps: FireVoiceActivityProps = {
      phase: "sending",
      title: "Sending note",
      transcriptPreview: "Check the deploy status",
    };
    startOrUpdateFireLiveActivity(nextProps);
    await flushMicrotasks();

    expect(firstUpdate).toHaveBeenCalledWith(nextProps);
    expect(duplicateEnd).toHaveBeenCalledWith("immediate");
    expect(FireVoiceActivity.getInstances()).toHaveLength(1);
  });

  it("finishes an active instance with a terminal state and an auto-dismiss after date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);

    startOrUpdateFireLiveActivity({
      phase: "sending",
      title: "Sending note",
      durationLabel: "0:09",
    });
    const [active] = FireVoiceActivity.getInstances();
    expect(active).toBeDefined();
    const endSpy = vi.spyOn(active!, "end");

    const sentProps: FireVoiceActivityProps = {
      phase: "sent",
      title: "Sent to Akiva Bot",
      durationLabel: "0:09",
      transcriptPreview: "Summarize today's alerts",
      deepLink: "/threads/env-1/thread-1",
    };
    finishFireLiveActivity(sentProps, 6);
    await flushMicrotasks();

    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledWith({ after: new Date(FIXED_NOW + 6_000) }, sentProps);
    expect(FireVoiceActivity.getInstances()).toEqual([]);
  });

  it("uses the default dismissal delay, immediate dismissal for non-positive delays, and no-ops when idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);

    const startSpy = vi.spyOn(FireVoiceActivity, "start");
    finishFireLiveActivity({ phase: "queued", title: "Saved offline" });
    expect(startSpy).not.toHaveBeenCalled();

    startOrUpdateFireLiveActivity({ phase: "sending", title: "Sending note" });
    const [queuedTarget] = FireVoiceActivity.getInstances();
    const queuedEnd = vi.spyOn(queuedTarget!, "end");
    const queuedProps: FireVoiceActivityProps = {
      phase: "queued",
      title: "Saved offline",
      subtitle: "Will send when back online",
    };
    finishFireLiveActivity(queuedProps);
    await flushMicrotasks();
    expect(queuedEnd).toHaveBeenCalledWith({ after: new Date(FIXED_NOW + 4_000) }, queuedProps);

    startOrUpdateFireLiveActivity({ phase: "sending", title: "Sending note" });
    const [immediateTarget] = FireVoiceActivity.getInstances();
    const immediateEnd = vi.spyOn(immediateTarget!, "end");
    const failedProps: FireVoiceActivityProps = {
      phase: "failed",
      title: "Could not send note",
      subtitle: "Tap to retry",
    };
    finishFireLiveActivity(failedProps, 0);
    await flushMicrotasks();
    expect(immediateEnd).toHaveBeenCalledWith("immediate", failedProps);
  });

  it("immediately dismisses active instances and clears ended instances on cancel", async () => {
    const first = FireVoiceActivity.start({ phase: "recording", title: "First" });
    const second = FireVoiceActivity.start({ phase: "recording", title: "Second" });
    const firstEnd = vi.spyOn(first, "end");
    const secondEnd = vi.spyOn(second, "end");
    const dismissEndedSpy = vi.spyOn(FireVoiceActivity, "dismissEnded");

    dismissFireLiveActivity();
    await flushMicrotasks();

    expect(firstEnd).toHaveBeenCalledWith("immediate");
    expect(secondEnd).toHaveBeenCalledWith("immediate");
    expect(dismissEndedSpy).toHaveBeenCalledTimes(1);
    expect(FireVoiceActivity.getInstances()).toEqual([]);
  });

  it("swallows synchronous throws and async rejections when Live Activities are disabled or fail", async () => {
    const unhandled: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      vi.spyOn(FireVoiceActivity, "start").mockImplementation(() => {
        throw new Error("Live Activities are disabled");
      });
      expect(() =>
        startOrUpdateFireLiveActivity({ phase: "recording", title: "Recording" }),
      ).not.toThrow();

      vi.spyOn(FireVoiceActivity, "getInstances").mockImplementation(() => {
        throw new Error("ActivityKit unavailable");
      });
      expect(() =>
        startOrUpdateFireLiveActivity({ phase: "recording", title: "Recording" }),
      ).not.toThrow();
      expect(() => finishFireLiveActivity({ phase: "sent", title: "Sent" }, 4)).not.toThrow();
      expect(() => dismissFireLiveActivity()).not.toThrow();

      vi.restoreAllMocks();
      const active = FireVoiceActivity.start({ phase: "recording", title: "Recording" });
      vi.spyOn(active, "update").mockRejectedValue(new Error("Activity gone"));
      const endSpy = vi.spyOn(active, "end").mockRejectedValue(new Error("Activity gone"));

      expect(() =>
        startOrUpdateFireLiveActivity({ phase: "transcribing", title: "Transcribing" }),
      ).not.toThrow();
      expect(() => finishFireLiveActivity({ phase: "failed", title: "Failed" }, 3)).not.toThrow();
      expect(() => dismissFireLiveActivity()).not.toThrow();
      await flushMicrotasks();

      expect(endSpy).toHaveBeenCalledTimes(2);
      expect(endSpy.mock.calls[1]).toEqual(["immediate"]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("falls back to immediate dismissal without props when terminal end() rejects", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);

    startOrUpdateFireLiveActivity({ phase: "sending", title: "Sending note" });
    const [active] = FireVoiceActivity.getInstances();
    expect(active).toBeDefined();
    const originalEnd = active!.end.bind(active);
    const endSpy = vi
      .spyOn(active!, "end")
      .mockRejectedValueOnce(new Error("Terminal payload rejected"))
      .mockImplementationOnce((policy, props) => originalEnd(policy, props));

    const sentProps: FireVoiceActivityProps = {
      phase: "sent",
      title: "Sent to Akiva Bot",
      deepLink: "/threads/env-1/thread-1",
    };
    finishFireLiveActivity(sentProps, 5);
    await flushMicrotasks();

    expect(endSpy).toHaveBeenCalledTimes(2);
    expect(endSpy.mock.calls[0]).toEqual([{ after: new Date(FIXED_NOW + 5_000) }, sentProps]);
    expect(endSpy.mock.calls[1]).toEqual(["immediate"]);
    expect(FireVoiceActivity.getInstances()).toEqual([]);
  });

  it("does not reuse an activity whose end() is still in flight when a new recording starts", async () => {
    startOrUpdateFireLiveActivity({ phase: "recording", title: "Recording A" });
    const [activityA] = FireVoiceActivity.getInstances();
    expect(activityA).toBeDefined();

    const originalEndA = activityA!.end.bind(activityA);
    let resolveEndA!: () => void;
    const endADeferred = new Promise<void>((resolve) => {
      resolveEndA = resolve;
    });
    const endASpy = vi.spyOn(activityA!, "end").mockImplementation(async (policy, props) => {
      await endADeferred;
      await originalEndA(policy, props);
    });
    const updateASpy = vi.spyOn(activityA!, "update");
    const startSpy = vi.spyOn(FireVoiceActivity, "start");

    finishFireLiveActivity({ phase: "sent", title: "Sent A" }, 4);
    expect(endASpy).toHaveBeenCalledTimes(1);

    const recordingBProps: FireVoiceActivityProps = {
      phase: "recording",
      title: "Recording B",
      durationLabel: "0:01",
    };
    startOrUpdateFireLiveActivity(recordingBProps);

    expect(updateASpy).not.toHaveBeenCalled();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(recordingBProps);

    const activityB = FireVoiceActivity.getInstances().find(
      (instance) => instance.getId() !== activityA!.getId(),
    );
    expect(activityB).toBeDefined();
    const updateBSpy = vi.spyOn(activityB!, "update");

    const transcribingBProps: FireVoiceActivityProps = {
      phase: "transcribing",
      title: "Transcribing B",
      durationLabel: "0:04",
    };
    startOrUpdateFireLiveActivity(transcribingBProps);
    expect(updateBSpy).toHaveBeenCalledWith(transcribingBProps);
    expect(updateASpy).not.toHaveBeenCalled();
    expect(endASpy).toHaveBeenCalledTimes(1);

    resolveEndA();
    await flushMicrotasks();

    const remaining = FireVoiceActivity.getInstances();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.getId()).toBe(activityB!.getId());
  });

  it("filters user interaction events to FireVoiceActivity instance IDs and factory name", () => {
    const active = FireVoiceActivity.start({ phase: "recording", title: "Recording voice note" });
    const received: Array<fireLiveActivityFallback.FireLiveActivityAction> = [];
    const unsubscribe = addFireLiveActivityInteractionListener((action) => {
      received.push(action);
    });

    emitStandInWidgetInteraction({ source: "SubscriptionUsage", target: "send" });
    emitStandInWidgetInteraction({ source: "live-activity-other", target: "send" });
    emitStandInWidgetInteraction({ source: active.getId(), target: "unknown" });
    emitStandInWidgetInteraction({ source: active.getId(), target: "send" });
    emitStandInWidgetInteraction({ source: active.getId(), target: "cancel" });
    emitStandInWidgetInteraction({ source: "FireVoiceActivity", target: "send" });

    expect(received).toEqual(["send", "cancel", "send"]);

    unsubscribe();
    emitStandInWidgetInteraction({ source: active.getId(), target: "send" });
    expect(received).toEqual(["send", "cancel", "send"]);

    vi.spyOn(ExpoWidgets, "addUserInteractionListener").mockImplementationOnce(() => {
      throw new Error("ExpoWidgets unavailable");
    });
    expect(() => {
      const cleanup = addFireLiveActivityInteractionListener(() => {});
      cleanup();
    }).not.toThrow();
  });

  it("protects an active recording Live Activity from unrelated queue updates, finishes, and dismissals until released", async () => {
    const releaseLease = claimFireRecordingLiveActivity();
    try {
      const recordingProps: FireVoiceActivityProps = {
        phase: "recording",
        title: "Recording voice note",
        startedAtMs: FIXED_NOW,
      };
      startOrUpdateFireLiveActivity(recordingProps);
      const [recordingActivity] = FireVoiceActivity.getInstances();
      expect(recordingActivity).toBeDefined();

      const updateSpy = vi.spyOn(recordingActivity!, "update");
      const endSpy = vi.spyOn(recordingActivity!, "end");

      startOrUpdateFireLiveActivity({
        phase: "transcribing",
        title: "Transcribing older offline note",
      });
      startOrUpdateFireLiveActivity({
        phase: "sending",
        title: "Sending older offline note",
      });
      finishFireLiveActivity(
        {
          phase: "sent",
          title: "Sent older offline note",
        },
        4,
      );
      dismissFireLiveActivity();
      await flushMicrotasks();

      expect(updateSpy).not.toHaveBeenCalled();
      expect(endSpy).not.toHaveBeenCalled();
      expect(FireVoiceActivity.getInstances()).toHaveLength(1);
      expect(FireVoiceActivity.getInstances()[0]?.getId()).toBe(recordingActivity!.getId());
      expect(
        (FireVoiceActivity.getInstances()[0] as unknown as { props: FireVoiceActivityProps }).props
          .phase,
      ).toBe("recording");

      releaseLease();

      const nextProps: FireVoiceActivityProps = {
        phase: "transcribing",
        title: "Transcribing saved recording",
      };
      startOrUpdateFireLiveActivity(nextProps);
      await flushMicrotasks();

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith(nextProps);
    } finally {
      releaseLease();
    }
  });
});

describe("fireLiveActivity non-iOS fallback", () => {
  it("exports safe no-op helpers", () => {
    expect(() =>
      fireLiveActivityFallback.startOrUpdateFireLiveActivity({
        phase: "recording",
        title: "Recording",
      }),
    ).not.toThrow();
    expect(() =>
      fireLiveActivityFallback.finishFireLiveActivity({ phase: "sent", title: "Sent" }, 4),
    ).not.toThrow();
    expect(() => fireLiveActivityFallback.dismissFireLiveActivity()).not.toThrow();
    expect(() => {
      const release = fireLiveActivityFallback.claimFireRecordingLiveActivity();
      release();
    }).not.toThrow();
    expect(() => {
      const unsubscribe = fireLiveActivityFallback.addFireLiveActivityInteractionListener(() => {});
      unsubscribe();
    }).not.toThrow();
  });
});

describe("FireVoiceActivity layout", () => {
  it("registers under FireVoiceActivity and renders each phase with semantic symbols and deep links", () => {
    const factory = FireVoiceActivity as unknown as {
      readonly name: string;
      readonly layout: LiveActivityComponent<FireVoiceActivityProps>;
    };
    expect(factory.name).toBe("FireVoiceActivity");

    const cases: ReadonlyArray<{
      readonly phase: FireVoiceActivityPhase;
      readonly expectedSymbol: string;
      readonly expectedTrailing: string;
      readonly durationLabel?: string;
    }> = [
      {
        phase: "recording",
        expectedSymbol: "sf:waveform",
        expectedTrailing: "0:14",
        durationLabel: "0:14",
      },
      {
        phase: "transcribing",
        expectedSymbol: "sf:waveform",
        expectedTrailing: "0:14",
        durationLabel: "0:14",
      },
      {
        phase: "sending",
        expectedSymbol: "sf:arrow.up.circle.fill",
        expectedTrailing: "Sending",
        durationLabel: "0:14",
      },
      {
        phase: "sent",
        expectedSymbol: "sf:checkmark.circle.fill",
        expectedTrailing: "Sent",
        durationLabel: "0:14",
      },
      { phase: "queued", expectedSymbol: "sf:icloud.slash", expectedTrailing: "Saved" },
      {
        phase: "failed",
        expectedSymbol: "sf:exclamationmark.triangle.fill",
        expectedTrailing: "Retry",
      },
    ];

    for (const entry of cases) {
      const layout = factory.layout(
        {
          phase: entry.phase,
          title: `Phase ${entry.phase}`,
          subtitle: "Status subtitle",
          durationLabel: entry.durationLabel,
          transcriptPreview: "Ship the Dynamic Island update",
          deepLink: "/threads/env-1/thread-1",
        },
        DARK_ENVIRONMENT,
      );

      expect(collectStrings(layout.compactLeading)).toContain(entry.expectedSymbol);
      expect(collectStrings(layout.compactTrailing)).toContain(entry.expectedTrailing);
      expect(collectStrings(layout.minimal)).toContain(entry.expectedSymbol);
      expect(collectStrings(layout.expandedLeading)).toContain("Akiva Bot");
      expect(collectStrings(layout.expandedCenter)).toContain(`Phase ${entry.phase}`);
      expect(collectStrings(layout.expandedBottom)).toContain("Ship the Dynamic Island update");
      expect(collectStrings(layout.expandedBottom)).toContain(
        "url:t3code://threads/env-1/thread-1",
      );
      expect(collectStrings(layout.banner)).toContain("Akiva Bot");
      expect(collectStrings(layout.banner)).toContain("url:t3code://threads/env-1/thread-1");
      if (entry.phase !== "recording") {
        expect(collectStrings(layout.banner).some((value) => value.startsWith("btn:"))).toBe(false);
        expect(
          collectStrings(layout.expandedBottom).some((value) => value.startsWith("btn:")),
        ).toBe(false);
      }
    }
  });

  it("renders a live SwiftUI timer and interactive Send/Cancel buttons during recording without widgetURL", () => {
    const factory = FireVoiceActivity as unknown as {
      readonly layout: LiveActivityComponent<FireVoiceActivityProps>;
    };

    const layout = factory.layout(
      {
        phase: "recording",
        title: "Recording voice note",
        subtitle: "Tap to return to Akiva Bot",
        startedAtMs: FIXED_NOW,
      },
      DARK_ENVIRONMENT,
    );

    const expectedTimer = `date:timer:${FIXED_NOW}`;
    const expectedCancel = "btn:cancel|label=Cancel|role=destructive|img=xmark";
    const expectedSend = "btn:send|label=Send|img=arrow.up.circle.fill";

    for (const slot of [
      layout.banner,
      layout.bannerSmall,
      layout.compactTrailing,
      layout.expandedTrailing,
    ]) {
      const tokens = collectStrings(slot);
      expect(tokens).toContain(expectedTimer);
      expect(tokens).not.toContain("Rec");
      expect(tokens.some((token) => token.startsWith("url:"))).toBe(false);
    }

    for (const interactiveSlot of [layout.banner, layout.expandedBottom]) {
      const tokens = collectStrings(interactiveSlot);
      expect(tokens).toContain(expectedCancel);
      expect(tokens).toContain(expectedSend);
      expect(tokens.some((token) => token.startsWith("url:"))).toBe(false);
    }
  });
});

const RUNTIME_ENV_ID = EnvironmentId.make("env-live-1");

function makeQueueItem(id: string, overrides: Partial<FireQueueItem> = {}): FireQueueItem {
  return {
    id,
    commandId: `fire:${id}`,
    threadId: `thread-${id}`,
    messageId: `msg-${id}`,
    firedAt: "2026-12-27T20:00:00.000Z",
    source: "voice-note",
    status: "pending",
    ...overrides,
  };
}

describe("fireAndForgetRuntime Live Activity transitions", () => {
  afterEach(() => {
    appAtomRegistry.set(fireQueueItemsAtom, []);
    appAtomRegistry.set(pendingFireResultsAtom, []);
    dismissFireToast();
  });

  it("transitions an audio note through transcribing, sending, and sent with thread deep link", async () => {
    const startSpy = vi.spyOn(fireLiveActivityFallback, "startOrUpdateFireLiveActivity");
    const finishSpy = vi.spyOn(fireLiveActivityFallback, "finishFireLiveActivity");
    const dismissSpy = vi.spyOn(fireLiveActivityFallback, "dismissFireLiveActivity");

    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue({
      environmentId: RUNTIME_ENV_ID,
      method: "fire.send",
    });
    vi.spyOn(fireQueueStore, "getFireAudioUri").mockResolvedValue("file:///audio/voice-1.m4a");
    vi.spyOn(fireQueueStore, "saveFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(fireQueueStore, "removeFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(fireTranscriber, "transcribeFireAudio").mockResolvedValue({
      text: "Check the deploy status",
      modelLabel: "cloud:openai",
    });
    vi.spyOn(runtimeState, "runAtomCommand").mockImplementation(async (_reg, _cmd, arg) => {
      const payload = arg as { readonly input: { readonly threadId?: ThreadId } };
      if ("threadId" in payload.input && payload.input.threadId) {
        return Exit.succeed({ threadId: payload.input.threadId }) as never;
      }
      return Exit.succeed(payload.input) as never;
    });

    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("item-1", {
        audioFileName: "item-1.m4a",
        durationMs: 14_000,
      }),
    ]);

    await drainFireQueue();

    expect(startSpy.mock.calls).toEqual([
      [
        {
          phase: "transcribing",
          title: "Transcribing voice note",
          durationLabel: "0:14",
        },
      ],
      [
        {
          phase: "sending",
          title: "Sending note",
          durationLabel: "0:14",
          transcriptPreview: "Check the deploy status",
        },
      ],
    ]);
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(finishSpy).toHaveBeenCalledWith(
      {
        phase: "sent",
        title: "Sent to agent",
        durationLabel: "0:14",
        transcriptPreview: "Check the deploy status",
        deepLink: "t3code://threads/env-live-1/thread-item-1",
      },
      4,
    );
    expect(dismissSpy).not.toHaveBeenCalled();
  });

  it("finishes with queued on device for scratch delivery", async () => {
    const startSpy = vi.spyOn(fireLiveActivityFallback, "startOrUpdateFireLiveActivity");
    const finishSpy = vi.spyOn(fireLiveActivityFallback, "finishFireLiveActivity");

    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue({
      environmentId: RUNTIME_ENV_ID,
      method: "scratch",
    });
    vi.spyOn(fireQueueStore, "saveFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(fireQueueStore, "removeFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(threadOutbox, "enqueueThreadOutboxMessage").mockResolvedValue(undefined as never);
    vi.spyOn(runtimeState, "runAtomCommand").mockResolvedValue(
      Exit.succeed({
        id: ProjectId.make("proj-scratch"),
        title: "Scratch",
        workspaceRoot: "/tmp/scratch",
      }) as never,
    );
    vi.spyOn(modelOptions, "resolveNewTaskModelSelection").mockReturnValue({
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    });

    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("scratch-1", {
        source: "in-app",
        text: "Draft a release checklist",
      }),
    ]);

    await drainFireQueue();

    expect(startSpy).toHaveBeenCalledWith({
      phase: "sending",
      title: "Sending note",
      durationLabel: undefined,
      transcriptPreview: "Draft a release checklist",
    });
    expect(finishSpy).toHaveBeenCalledWith(
      {
        phase: "queued",
        title: "Queued on device",
        subtitle: "Waiting to deliver",
        transcriptPreview: "Draft a release checklist",
      },
      3,
    );
  });

  it("finishes with failed on permanent failure and queued on transient/mid-flight failures", async () => {
    const finishSpy = vi.spyOn(fireLiveActivityFallback, "finishFireLiveActivity");
    const target = { environmentId: RUNTIME_ENV_ID, method: "fire.send" as const };

    vi.spyOn(fireQueueStore, "getFireAudioUri").mockResolvedValue("file:///audio/voice.m4a");
    vi.spyOn(fireQueueStore, "saveFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(fireQueueStore, "removeFireQueueItem").mockResolvedValue(undefined);

    const pickSpy = vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue(target);
    vi.spyOn(fireTranscriber, "transcribeFireAudio").mockResolvedValue({
      text: "   ",
      modelLabel: "cloud:openai",
    });

    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("perm-fail", { audioFileName: "perm.m4a", durationMs: 5_000 }),
    ]);
    await drainFireQueue();

    expect(finishSpy).toHaveBeenLastCalledWith(
      {
        phase: "failed",
        title: "Could not send note",
        subtitle: "No speech detected in recording.",
      },
      5,
    );

    finishSpy.mockClear();
    vi.spyOn(fireTranscriber, "transcribeFireAudio").mockResolvedValue({
      text: "Check logs",
      modelLabel: "cloud:openai",
    });
    pickSpy.mockReturnValueOnce(target).mockReturnValueOnce(null);
    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("mid-flight-offline", { audioFileName: "mid.m4a", durationMs: 6_000 }),
    ]);
    await drainFireQueue();

    expect(finishSpy).toHaveBeenLastCalledWith(
      {
        phase: "queued",
        title: "Saved on device",
        subtitle: "Will send when back online",
      },
      3,
    );

    finishSpy.mockClear();
    pickSpy.mockReturnValue(target);
    vi.spyOn(runtimeState, "runAtomCommand").mockImplementation(async (_reg, _cmd, arg) => {
      const payload = arg as { readonly input: { readonly threadId?: ThreadId } };
      if ("threadId" in payload.input && payload.input.threadId) {
        return Exit.succeed({ threadId: ThreadId.make("different-thread") }) as never;
      }
      return Exit.succeed(payload.input) as never;
    });
    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("unknown-send", { text: "Retry later" }),
    ]);
    await drainFireQueue();

    expect(finishSpy).toHaveBeenLastCalledWith(
      {
        phase: "queued",
        title: "Saved on device",
        subtitle: "Will send when back online",
      },
      3,
    );

    finishSpy.mockClear();
    pickSpy.mockReturnValueOnce(target).mockReturnValueOnce(null);
    vi.spyOn(fireTranscriber, "transcribeFireAudio").mockRejectedValueOnce(
      new Error("Temporary network error"),
    );
    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("transient-fail", { audioFileName: "transient.m4a", durationMs: 4_000 }),
    ]);
    await drainFireQueue();

    expect(finishSpy).toHaveBeenLastCalledWith(
      {
        phase: "queued",
        title: "Saved on device",
        subtitle: "Will send when back online",
      },
      3,
    );
  });

  it("dismisses Live Activity on deleteFireQueueItem only when no other item is actively processing", async () => {
    const dismissSpy = vi.spyOn(fireLiveActivityFallback, "dismissFireLiveActivity");
    vi.spyOn(fireQueueStore, "removeFireQueueItem").mockResolvedValue(undefined);

    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("active-1", { status: "sending", text: "In flight" }),
      makeQueueItem("failed-1", { status: "failed", text: "Failed note", error: "Oops" }),
    ]);

    await deleteFireQueueItem("failed-1");
    expect(dismissSpy).not.toHaveBeenCalled();

    appAtomRegistry.set(fireQueueItemsAtom, [
      makeQueueItem("pending-1", { status: "pending", text: "Pending note" }),
    ]);

    await deleteFireQueueItem("pending-1");
    expect(dismissSpy).toHaveBeenCalledTimes(1);
  });

  it("finishes recording Live Activity as queued when enqueueFireVoiceNote saves while offline", async () => {
    const finishSpy = vi.spyOn(fireLiveActivityFallback, "finishFireLiveActivity");
    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue(null);
    vi.spyOn(fireQueueStore, "saveFireRecording").mockImplementation(async (item) => ({
      ...item,
      audioFileName: `${item.id}.m4a`,
    }));

    await enqueueFireVoiceNote({ recordingUri: "file:///tmp/offline.m4a", durationMs: 8_000 });

    expect(finishSpy).toHaveBeenCalledWith(
      {
        phase: "queued",
        title: "Saved on device",
        subtitle: "Will send when back online",
      },
      3,
    );
  });
});

describe("FireVoiceRecorderModal Live Activity transitions", () => {
  const flushHost = async (turns = 12) => {
    for (let i = 0; i < turns; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  afterEach(() => {
    closeFireVoiceRecorder();
    appAtomRegistry.set(fireQueueItemsAtom, []);
    dismissFireToast();
  });

  it("starts Live Activity once on recording start and dismisses on cancel, typing, error, and save failure but not save success", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const startSpy = vi.spyOn(fireLiveActivityFallback, "startOrUpdateFireLiveActivity");
    const dismissSpy = vi.spyOn(fireLiveActivityFallback, "dismissFireLiveActivity");
    const audioModule = AudioModule as unknown as {
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(2048);

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });
      vi.useFakeTimers();

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith({
        phase: "recording",
        title: "Recording voice note",
        subtitle: "Tap to return to Akiva Bot",
        startedAtMs: expect.any(Number),
      });

      await act(async () => {
        vi.advanceTimersByTime(450);
      });
      expect(startSpy).toHaveBeenCalledTimes(1);

      const cancelButton = container.querySelector('[aria-label="Cancel"]');
      expect(cancelButton).not.toBeNull();
      await act(async () => {
        cancelButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();
      expect(dismissSpy).toHaveBeenCalledTimes(1);

      startSpy.mockClear();
      dismissSpy.mockClear();
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();
      expect(startSpy).toHaveBeenCalledTimes(1);

      const typeButton = container.querySelector(
        '[aria-label="Discard and type"], [aria-label="Type"]',
      );
      expect(typeButton).not.toBeNull();
      await act(async () => {
        typeButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();
      expect(dismissSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        closeFireVoiceRecorder();
      });
      await flushHost();

      startSpy.mockClear();
      dismissSpy.mockClear();
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: false });
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();
      expect(startSpy).not.toHaveBeenCalled();
      expect(dismissSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        closeFireVoiceRecorder();
      });
      await flushHost();

      startSpy.mockClear();
      dismissSpy.mockClear();
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });
      vi.spyOn(fireQueueStore, "saveFireRecording").mockRejectedValueOnce(new Error("Disk full"));
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();
      expect(startSpy).toHaveBeenCalledTimes(1);

      const saveFailButton = container.querySelector(
        '[aria-label="Save"], [aria-label="Save offline"], [aria-label="Fire"]',
      );
      expect(saveFailButton).not.toBeNull();
      await act(async () => {
        saveFailButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();
      expect(dismissSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        closeFireVoiceRecorder();
      });
      await flushHost();

      startSpy.mockClear();
      dismissSpy.mockClear();
      vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue({
        environmentId: RUNTIME_ENV_ID,
        method: "fire.send",
      });
      vi.spyOn(fireQueueStore, "saveFireRecording").mockImplementation(async (item) => ({
        ...item,
        audioFileName: `${item.id}.m4a`,
      }));
      vi.spyOn(fireQueueStore, "getFireAudioUri").mockResolvedValue("file:///audio/saved.m4a");
      vi.spyOn(fireQueueStore, "saveFireQueueItem").mockResolvedValue(undefined);
      vi.spyOn(fireQueueStore, "removeFireQueueItem").mockResolvedValue(undefined);
      vi.spyOn(fireTranscriber, "transcribeFireAudio").mockResolvedValue({
        text: "Ship it",
        modelLabel: "cloud:openai",
      });
      vi.spyOn(runtimeState, "runAtomCommand").mockImplementation(async (_reg, _cmd, arg) => {
        const payload = arg as { readonly input: { readonly threadId?: ThreadId } };
        if ("threadId" in payload.input && payload.input.threadId) {
          return Exit.succeed({ threadId: payload.input.threadId }) as never;
        }
        return Exit.succeed(payload.input) as never;
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();

      const saveButton = container.querySelector(
        '[aria-label="Save"], [aria-label="Save offline"], [aria-label="Fire"]',
      );
      expect(saveButton).not.toBeNull();
      await act(async () => {
        saveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();

      expect(dismissSpy).not.toHaveBeenCalled();
      expect(startSpy.mock.calls.map(([props]) => props.phase)).toEqual([
        "recording",
        "transcribing",
        "sending",
      ]);
    } finally {
      sizeSpy.mockRestore();
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("keeps recording active across AppState backgrounding, syncs duration on return, and preserves interrupted audio", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const startSpy = vi.spyOn(fireLiveActivityFallback, "startOrUpdateFireLiveActivity");
    const dismissSpy = vi.spyOn(fireLiveActivityFallback, "dismissFireLiveActivity");
    const setModeSpy = vi.spyOn(ExpoAudio, "setAudioModeAsync");
    const saveRecordingSpy = vi
      .spyOn(fireQueueStore, "saveFireRecording")
      .mockImplementation(async (item) => ({
        ...item,
        audioFileName: `${item.id}.m4a`,
      }));
    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue(null);

    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const index = appStateListeners.indexOf(listener as (state: string) => void);
          if (index >= 0) appStateListeners.splice(index, 1);
        },
      };
    });

    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(4096);
    const deleteSpy = vi.spyOn(File.prototype, "delete");

    let isRecording = true;
    let durationMillis = 0;
    const stopSpy = vi.fn(async () => {
      isRecording = false;
    });
    class BackgroundableRecorder {
      uri = "file:///sandbox/Cache/fire-bg-note.m4a";
      async prepareToRecordAsync() {}
      record() {
        isRecording = true;
      }
      getStatus() {
        return { isRecording, durationMillis, metering: -28, url: this.uri };
      }
      addListener() {
        return { remove: () => {} };
      }
      stop = stopSpy;
      release() {
        isRecording = false;
      }
    }

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW);
      audioModule.AudioRecorder = BackgroundableRecorder;
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();

      expect(setModeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          allowsRecording: true,
          allowsBackgroundRecording: true,
          shouldPlayInBackground: true,
        }),
      );
      expect(startSpy).toHaveBeenCalledWith({
        phase: "recording",
        title: "Recording voice note",
        subtitle: "Tap to return to Akiva Bot",
        startedAtMs: FIXED_NOW,
      });

      await act(async () => {
        for (const listener of Array.from(appStateListeners)) listener("background");
      });
      await flushHost();

      expect(stopSpy).not.toHaveBeenCalled();
      expect(saveRecordingSpy).not.toHaveBeenCalled();
      expect(dismissSpy).not.toHaveBeenCalled();
      expect(appAtomRegistry.get(fireRecorderOpenAtom)).toBe(true);

      durationMillis = 12_000;
      await act(async () => {
        for (const listener of Array.from(appStateListeners)) listener("active");
      });
      await flushHost();
      expect(container.textContent).toContain("0:12");
      expect(stopSpy).not.toHaveBeenCalled();

      durationMillis = 0;
      vi.setSystemTime(FIXED_NOW + 25_000);
      await act(async () => {
        for (const listener of Array.from(appStateListeners)) listener("active");
      });
      await flushHost();
      expect(container.textContent).toContain("0:25");

      isRecording = false;
      durationMillis = 27_000;
      await act(async () => {
        for (const listener of Array.from(appStateListeners)) listener("active");
      });
      await flushHost();

      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(dismissSpy).toHaveBeenCalledTimes(1);
      expect(saveRecordingSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Voice recording was interrupted.");
      expect(container.querySelector('[aria-label="Discard"]')).not.toBeNull();

      const sendPreservedButton = container.querySelector(
        '[aria-label="Save"], [aria-label="Save offline"], [aria-label="Fire"]',
      );
      expect(sendPreservedButton).not.toBeNull();
      await act(async () => {
        sendPreservedButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();

      expect(saveRecordingSpy).toHaveBeenCalledTimes(1);
      expect(saveRecordingSpy.mock.calls[0]?.[1]).toBe("file:///sandbox/Cache/fire-bg-note.m4a");
      expect(appAtomRegistry.get(fireRecorderOpenAtom)).toBe(false);
    } finally {
      sizeSpy.mockRestore();
      deleteSpy.mockRestore();
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("handles Live Activity send and cancel interactions while recording", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let interactionListener:
      | ((action: fireLiveActivityFallback.FireLiveActivityAction) => void)
      | null = null;
    const removeInteractionSpy = vi.fn(() => {
      interactionListener = null;
    });
    vi.spyOn(fireLiveActivityFallback, "addFireLiveActivityInteractionListener").mockImplementation(
      (listener) => {
        interactionListener = listener;
        return removeInteractionSpy;
      },
    );
    const startSpy = vi.spyOn(fireLiveActivityFallback, "startOrUpdateFireLiveActivity");
    const finishSpy = vi.spyOn(fireLiveActivityFallback, "finishFireLiveActivity");
    const dismissSpy = vi.spyOn(fireLiveActivityFallback, "dismissFireLiveActivity");

    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue({
      environmentId: RUNTIME_ENV_ID,
      method: "fire.send",
    });
    vi.spyOn(fireQueueStore, "saveFireRecording").mockImplementation(async (item) => ({
      ...item,
      audioFileName: `${item.id}.m4a`,
    }));
    vi.spyOn(fireQueueStore, "getFireAudioUri").mockResolvedValue("file:///audio/live-send.m4a");
    vi.spyOn(fireQueueStore, "saveFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(fireQueueStore, "removeFireQueueItem").mockResolvedValue(undefined);
    vi.spyOn(fireTranscriber, "transcribeFireAudio").mockResolvedValue({
      text: "Sent from Dynamic Island",
      modelLabel: "cloud:openai",
    });
    vi.spyOn(runtimeState, "runAtomCommand").mockImplementation(async (_reg, _cmd, arg) => {
      const payload = arg as { readonly input: { readonly threadId?: ThreadId } };
      if ("threadId" in payload.input && payload.input.threadId) {
        return Exit.succeed({ threadId: payload.input.threadId }) as never;
      }
      return Exit.succeed(payload.input) as never;
    });

    const audioModule = AudioModule as unknown as {
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(2048);
    const deleteSpy = vi.spyOn(File.prototype, "delete");

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();
      expect(interactionListener).not.toBeNull();

      await act(async () => {
        interactionListener?.("send");
      });
      await flushHost(20);

      expect(appAtomRegistry.get(fireRecorderOpenAtom)).toBe(false);
      expect(dismissSpy).not.toHaveBeenCalled();
      expect(startSpy.mock.calls.map(([props]) => props.phase)).toEqual([
        "recording",
        "transcribing",
        "sending",
      ]);
      expect(finishSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "sent",
          transcriptPreview: "Sent from Dynamic Island",
        }),
        4,
      );

      startSpy.mockClear();
      finishSpy.mockClear();
      dismissSpy.mockClear();
      deleteSpy.mockClear();

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();
      expect(interactionListener).not.toBeNull();

      await act(async () => {
        interactionListener?.("cancel");
      });
      await flushHost();

      expect(appAtomRegistry.get(fireRecorderOpenAtom)).toBe(false);
      expect(dismissSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(finishSpy).not.toHaveBeenCalled();
    } finally {
      sizeSpy.mockRestore();
      deleteSpy.mockRestore();
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("does not delete an interrupted recording when Send claims it and the modal unmounts before stop settles", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let interactionListener:
      | ((action: fireLiveActivityFallback.FireLiveActivityAction) => void)
      | null = null;
    vi.spyOn(fireLiveActivityFallback, "addFireLiveActivityInteractionListener").mockImplementation(
      (listener) => {
        interactionListener = listener;
        return () => {
          interactionListener = null;
        };
      },
    );
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const index = appStateListeners.indexOf(listener as (state: string) => void);
          if (index >= 0) appStateListeners.splice(index, 1);
        },
      };
    });
    const saveRecordingSpy = vi
      .spyOn(fireQueueStore, "saveFireRecording")
      .mockImplementation(async (item) => ({
        ...item,
        audioFileName: `${item.id}.m4a`,
      }));
    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue(null);

    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(4096);
    const deleteSpy = vi.spyOn(File.prototype, "delete");

    let isRecording = true;
    let resolveStop!: () => void;
    const stopDeferred = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });

    class SlowStopRecorder {
      uri = "file:///sandbox/Cache/fire-unmount-send.m4a";
      async prepareToRecordAsync() {}
      record() {
        isRecording = true;
      }
      getStatus() {
        return { isRecording, durationMillis: 7_000, metering: -25, url: this.uri };
      }
      addListener() {
        return { remove: () => {} };
      }
      stop() {
        isRecording = false;
        return stopDeferred;
      }
      release() {
        isRecording = false;
      }
    }

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      audioModule.AudioRecorder = SlowStopRecorder;
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();

      isRecording = false;
      await act(async () => {
        for (const listener of Array.from(appStateListeners)) listener("active");
      });
      await flushHost();

      await act(async () => {
        interactionListener?.("send");
      });
      await flushHost();

      await act(async () => {
        root.unmount();
      });

      await act(async () => {
        resolveStop();
      });
      await flushHost(20);

      expect(deleteSpy).not.toHaveBeenCalled();
      expect(saveRecordingSpy).toHaveBeenCalledTimes(1);
      expect(saveRecordingSpy.mock.calls[0]?.[1]).toBe(
        "file:///sandbox/Cache/fire-unmount-send.m4a",
      );
    } finally {
      sizeSpy.mockRestore();
      deleteSpy.mockRestore();
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("preserves the native completion event URL when isFinished fires with cleared recorder.uri and failing stop()", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const saveRecordingSpy = vi
      .spyOn(fireQueueStore, "saveFireRecording")
      .mockImplementation(async (item) => ({
        ...item,
        audioFileName: `${item.id}.m4a`,
      }));
    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue(null);

    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(3072);

    let statusListener:
      | ((event: {
          readonly id: string;
          readonly isFinished: boolean;
          readonly hasError: boolean;
          readonly error: string | null;
          readonly url: string | null;
        }) => void)
      | null = null;

    class NativeFinishedRecorder {
      uri: string | null = "file:///sandbox/Cache/initial.m4a";
      async prepareToRecordAsync() {}
      record() {}
      getStatus() {
        return { isRecording: false, durationMillis: 9_000, metering: -30, url: null };
      }
      addListener(_name: string, listener: NonNullable<typeof statusListener>) {
        statusListener = listener;
        return {
          remove: () => {
            statusListener = null;
          },
        };
      }
      async stop() {
        throw new Error("Recorder already stopped");
      }
      release() {}
    }

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      let currentInstance: NativeFinishedRecorder | null = null;
      audioModule.AudioRecorder = class extends NativeFinishedRecorder {
        constructor() {
          super();
          currentInstance = this;
        }
      };
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();
      expect(statusListener).not.toBeNull();

      currentInstance!.uri = null;
      await act(async () => {
        statusListener?.({
          id: "rec-native-finished",
          isFinished: true,
          hasError: false,
          error: null,
          url: "file:///sandbox/Cache/native-finished.m4a",
        });
      });
      await flushHost();

      expect(container.textContent).toContain("Voice recording was interrupted.");
      expect(container.textContent).not.toContain("couldn’t be read");

      const sendPreservedButton = container.querySelector(
        '[aria-label="Save"], [aria-label="Save offline"], [aria-label="Fire"]',
      );
      expect(sendPreservedButton).not.toBeNull();
      await act(async () => {
        sendPreservedButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();

      expect(saveRecordingSpy).toHaveBeenCalledTimes(1);
      expect(saveRecordingSpy.mock.calls[0]?.[1]).toBe("file:///sandbox/Cache/native-finished.m4a");
    } finally {
      sizeSpy.mockRestore();
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("dismisses the recording Live Activity and deletes the temp file when unmounting during an unclaimed interruption", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const dismissSpy = vi.spyOn(fireLiveActivityFallback, "dismissFireLiveActivity");
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const index = appStateListeners.indexOf(listener as (state: string) => void);
          if (index >= 0) appStateListeners.splice(index, 1);
        },
      };
    });

    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(4096);
    const deleteSpy = vi.spyOn(File.prototype, "delete");

    let isRecording = true;
    let resolveStop!: () => void;
    const stopDeferred = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });

    class SlowInterruptRecorder {
      uri = "file:///sandbox/Cache/fire-unmount-discard.m4a";
      async prepareToRecordAsync() {}
      record() {
        isRecording = true;
      }
      getStatus() {
        return { isRecording, durationMillis: 5_000, metering: -22, url: this.uri };
      }
      addListener() {
        return { remove: () => {} };
      }
      stop() {
        isRecording = false;
        return stopDeferred;
      }
      release() {
        isRecording = false;
      }
    }

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      audioModule.AudioRecorder = SlowInterruptRecorder;
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();

      isRecording = false;
      await act(async () => {
        for (const listener of Array.from(appStateListeners)) listener("active");
      });
      await flushHost();

      await act(async () => {
        root.unmount();
      });
      expect(dismissSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveStop();
      });
      await flushHost(12);

      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      sizeSpy.mockRestore();
      deleteSpy.mockRestore();
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("claims the recording Live Activity lease on start and releases it before enqueueing on Send", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const events: Array<string> = [];
    vi.spyOn(fireLiveActivityFallback, "claimFireRecordingLiveActivity").mockImplementation(() => {
      events.push("claim");
      return () => {
        events.push("release");
      };
    });
    vi.spyOn(fireLiveActivityFallback, "startOrUpdateFireLiveActivity").mockImplementation(
      (props) => {
        events.push(`start:${props.phase}`);
      },
    );
    vi.spyOn(fireQueueStore, "saveFireRecording").mockImplementation(async (item) => {
      events.push("enqueue");
      return {
        ...item,
        audioFileName: `${item.id}.m4a`,
      };
    });
    vi.spyOn(fireEnvironment, "pickFireTarget").mockReturnValue(null);

    const audioModule = AudioModule as unknown as {
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(2048);

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    try {
      audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

      await act(async () => {
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <FireAndForgetHost onOpen={vi.fn()} />
            </AppearancePreferencesProvider>
          </RegistryContext>,
        );
      });

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flushHost();

      const saveButton = container.querySelector(
        '[aria-label="Save"], [aria-label="Save offline"], [aria-label="Fire"]',
      );
      expect(saveButton).not.toBeNull();
      await act(async () => {
        saveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flushHost();

      expect(events).toEqual(["claim", "start:recording", "release", "enqueue"]);
    } finally {
      sizeSpy.mockRestore();
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
