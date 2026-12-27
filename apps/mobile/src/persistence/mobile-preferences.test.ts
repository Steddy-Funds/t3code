import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock("./mobile-database", () => ({ MobileDatabase: {} }));

import { sanitizePreferences, type Preferences } from "./mobile-preferences";

describe("sanitizePreferences", () => {
  it("preserves the chosen fire destination and the return to automatic routing", () => {
    const fireEnvironmentId = EnvironmentId.make("selected");
    expect(sanitizePreferences({ fireEnvironmentId })).toEqual({ fireEnvironmentId });
    expect(sanitizePreferences({ fireEnvironmentId: null })).toEqual({ fireEnvironmentId: null });
    expect(sanitizePreferences({ fireEnvironmentId: "" as never })).toEqual({});
  });

  it("loads stored JSON without any of the new thread-management keys", () => {
    const legacy = {
      workingShelfEnabled: true,
      threadListWorkingShelfExpanded: false,
      themeMode: "dark",
    } as Preferences;

    expect(sanitizePreferences(legacy)).toEqual({
      workingShelfEnabled: true,
      threadListWorkingShelfExpanded: false,
      themeMode: "dark",
    });
  });

  it("keeps valid thread-management preferences and drops invalid values", () => {
    const valid = sanitizePreferences({
      backgroundedShelfEnabled: false,
      reviewShelfEnabled: true,
      threadListBackgroundedShelfExpanded: true,
      threadListReviewShelfExpanded: false,
      threadListReviewShelfFilter: "draft",
      threadListWorkingShelfSort: "burn",
      threadCardDetails: { branch: false, agentLineage: true },
      snoozeReasonPromptEnabled: false,
    });
    expect(valid).toEqual({
      backgroundedShelfEnabled: false,
      reviewShelfEnabled: true,
      threadListBackgroundedShelfExpanded: true,
      threadListReviewShelfExpanded: false,
      threadListReviewShelfFilter: "draft",
      threadListWorkingShelfSort: "burn",
      threadCardDetails: { agentLineage: true },
      threadRowLayout: expect.objectContaining({
        hidden: expect.arrayContaining(["branch:wide"]),
      }),
      snoozeReasonPromptEnabled: false,
    });
    // The switch moved into the row layout once; loading again changes nothing.
    expect(sanitizePreferences(valid)).toEqual(valid);

    const malformed = sanitizePreferences({
      backgroundedShelfEnabled: "yes" as never,
      reviewShelfEnabled: 1 as never,
      threadListReviewShelfFilter: "merged" as never,
      threadListWorkingShelfSort: "alphabetical" as never,
      threadCardDetails: { branch: false, bad: "nope" as never },
      snoozeReasonPromptEnabled: null as never,
    });
    expect(malformed).toEqual({
      threadCardDetails: {},
      threadRowLayout: valid.threadRowLayout,
    });
  });

  it("keeps the created-date view and pin chip picks, and drops malformed ones", () => {
    expect(
      sanitizePreferences({
        threadListCreatedView: true,
        pinChipPicked: ["incident", 3 as never],
        pinChipSeen: { incident: ["env:a", 1 as never], focus: "env:b" as never },
      }),
    ).toEqual({
      threadListCreatedView: true,
      pinChipPicked: ["incident"],
      pinChipSeen: { incident: ["env:a"] },
    });
    expect(
      sanitizePreferences({
        threadListCreatedView: "yes" as never,
        pinChipPicked: "incident" as never,
        pinChipSeen: ["incident"] as never,
      }),
    ).toEqual({});
  });
});
