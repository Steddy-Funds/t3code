import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  recordSnooze: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  goBack: vi.fn(),
  restartUndoExpiry: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("button", null, children),
  ScrollView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  View: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: mocks.goBack }),
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return {
    ...gt,
    useGT: () => (text: string) => text,
    useLocale: () => "en",
    useMessages: () => gt.mSource,
  };
});
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("span", null, children),
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { recordSnooze: { key: "recordSnooze" } },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.recordSnooze,
}));
vi.mock("../home/thread-undo-notice", () => ({
  restartThreadUndoNoticeExpiry: mocks.restartUndoExpiry,
}));

import { SnoozeReasonSheet } from "./SnoozeReasonSheet";

afterEach(() => {
  mocks.recordSnooze.mockClear();
  mocks.goBack.mockClear();
  mocks.restartUndoExpiry.mockClear();
});

describe("SnoozeReasonSheet", () => {
  it("records explicit reason: null when dismissed without an answer or picker", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");
    const snoozeId = CommandId.make("cmd-1");

    act(() => {
      root.render(
        <SnoozeReasonSheet
          route={{
            params: {
              environmentId,
              threadId,
              snoozeId,
              snoozedUntil: "2099-01-01T09:00:00.000Z",
            },
          }}
        />,
      );
    });
    act(() => {
      root.unmount();
    });

    expect(mocks.recordSnooze).toHaveBeenCalledTimes(1);
    expect(mocks.recordSnooze).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId,
        snoozeId,
        reason: null,
      },
    });
    expect(mocks.restartUndoExpiry).toHaveBeenCalledTimes(1);
  });
});
