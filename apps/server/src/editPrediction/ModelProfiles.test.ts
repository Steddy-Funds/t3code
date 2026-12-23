import { describe, expect, it } from "@effect/vitest";

import { DEFAULT_TAB_COMPLETION_MODEL, profileFor } from "./ModelProfiles.ts";

describe("profileFor", () => {
  it("asks Astra and Luna for no reasoning, and Haiku and the tab models for tagged lines", () => {
    expect(profileFor("gpt-6.3-astra")).toMatchObject({
      format: "taggedLines",
      params: { reasoning_effort: "none" },
    });
    expect(profileFor("gpt-6-luna").params).toEqual({ reasoning_effort: "none" });
    expect(profileFor("claude-haiku-5-5")).toMatchObject({
      format: "taggedLines",
      params: { reasoning_effort: "none" },
    });
    expect(profileFor("tab_jump_flash_lite_preview")).toMatchObject({
      format: "taggedLines",
      params: {},
    });
  });

  it("falls back to tagged lines for a model no row names", () => {
    expect(profileFor("some/other-model")).toMatchObject({ format: "taggedLines", params: {} });
  });

  it("makes the default model one the profiles ask for no reasoning", () => {
    expect(DEFAULT_TAB_COMPLETION_MODEL).toBe("gpt-6.3-astra");
    expect(profileFor(DEFAULT_TAB_COMPLETION_MODEL).params).toEqual({ reasoning_effort: "none" });
  });
});
