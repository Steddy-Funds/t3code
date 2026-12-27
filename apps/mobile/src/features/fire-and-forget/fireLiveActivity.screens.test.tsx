import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { LiveActivityComponent, LiveActivityEnvironment } from "expo-widgets";

import FireVoiceActivity, {
  type FireVoiceActivityPhase,
  type FireVoiceActivityProps,
} from "../../widgets/FireVoiceActivity";
import {
  dismissFireLiveActivity as dismissFallbackFireLiveActivity,
  finishFireLiveActivity as finishFallbackFireLiveActivity,
  startOrUpdateFireLiveActivity as startOrUpdateFallbackFireLiveActivity,
} from "./fireLiveActivity";
import {
  dismissFireLiveActivity,
  finishFireLiveActivity,
  startOrUpdateFireLiveActivity,
} from "./fireLiveActivity.ios";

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
});

describe("fireLiveActivity non-iOS fallback", () => {
  it("exports safe no-op helpers", () => {
    expect(() =>
      startOrUpdateFallbackFireLiveActivity({ phase: "recording", title: "Recording" }),
    ).not.toThrow();
    expect(() => finishFallbackFireLiveActivity({ phase: "sent", title: "Sent" }, 4)).not.toThrow();
    expect(() => dismissFallbackFireLiveActivity()).not.toThrow();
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
    }
  });
});
