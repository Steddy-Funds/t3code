import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as undoNotice from "./thread-undo-notice";

afterEach(() => {
  undoNotice.dismissThreadUndoNotice();
  vi.useRealTimers();
});

describe("thread-undo-notice", () => {
  it("restarts the 5s expiry window when a sheet closes over the notice", () => {
    vi.useFakeTimers();
    const claim = ThreadUndo.begin("snooze", "env:thread-1");
    undoNotice.showThreadUndoNotice({
      action: "Snoozed",
      claim,
      undo: async () => undefined,
    });

    vi.advanceTimersByTime(4_000);
    expect(undoNotice.readThreadUndoNotice()).not.toBeNull();

    undoNotice.restartThreadUndoNoticeExpiry();

    vi.advanceTimersByTime(4_000);
    expect(undoNotice.readThreadUndoNotice()).not.toBeNull();

    vi.advanceTimersByTime(1_001);
    expect(undoNotice.readThreadUndoNotice()).toBeNull();
  });
});
