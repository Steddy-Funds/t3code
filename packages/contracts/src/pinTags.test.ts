import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { OrchestrationV2Command } from "./orchestrationV2.ts";
import {
  DEFAULT_PIN_TAGS,
  effectivePinClass,
  MAX_PIN_TAGS,
  PinTagDefinition,
  pinTagOf,
  pinTagSlugs,
  withPinTags,
} from "./pinTags.ts";
import { ClientSettingsSchema, ServerSettings, ServerSettingsPatch } from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);
const decodeDefinition = Schema.decodeUnknownSync(PinTagDefinition);
const decodeCommand = Schema.decodeUnknownExit(OrchestrationV2Command);

const definition = (slug: string, overrides: Record<string, unknown> = {}) => ({
  slug,
  label: slug,
  description: "",
  icon: "flag",
  color: "teal",
  animation: "none",
  countMode: "total",
  autoAdd: false,
  alert: "normal",
  sound: "default",
  remind: "off",
  ...overrides,
});

describe("PinTagDefinition", () => {
  it("reads an animation, sound or remind from a newer client as its default", () => {
    const decoded = decodeDefinition(
      definition("deploys", { animation: "spin", sound: "trumpet", remind: "1h" }),
    );
    expect(decoded).toMatchObject({ animation: "none", sound: "default", remind: "off" });
  });

  it("fills animation, sound and remind when an entry has none", () => {
    const { animation: _a, sound: _s, remind: _r, ...bare } = definition("deploys");
    expect(decodeDefinition(bare)).toMatchObject({
      animation: "none",
      sound: "default",
      remind: "off",
    });
  });

  it("keeps a bundled sound", () => {
    expect(decodeDefinition(definition("deploys", { sound: "alarm" })).sound).toBe("alarm");
  });

  it.each([
    ["an uppercase slug", { slug: "Deploys" }],
    ["a slug past 32 characters", { slug: "a".repeat(33) }],
    ["a label past 40 characters", { label: "x".repeat(41) }],
    ["a description past 200 characters", { description: "x".repeat(201) }],
    ["an unknown count mode", { countMode: "some" }],
    ["an unknown colour", { color: "chartreuse" }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => decodeDefinition(definition("deploys", overrides))).toThrow();
  });
});

describe("ServerSettings.pinTags", () => {
  it("defaults to the presets, incident first and pin last", () => {
    const pinTags = decodeServerSettings({}).pinTags;
    expect(pinTags.map((tag) => tag.slug)).toEqual(["incident", "focus", "follow-up", "pin"]);
    expect(pinTags[0]).toMatchObject({
      countMode: "attention",
      autoAdd: true,
      alert: "urgent",
      remind: "5m",
      color: "red",
    });
    expect(pinTags).toEqual(DEFAULT_PIN_TAGS);
  });

  it("drops a bad entry alone and appends pin when it is missing", () => {
    const settings = decodeServerSettings({
      pinTags: [definition("deploys"), { slug: "Broken Slug" }, definition("reviews")],
      hideTaggedThreads: true,
    });
    expect(settings.pinTags.map((tag) => tag.slug)).toEqual(["deploys", "reviews", "pin"]);
    expect(settings.hideTaggedThreads).toBe(true);
  });

  it("keeps the first of a duplicate slug", () => {
    const settings = decodeServerSettings({
      pinTags: [definition("pin", { label: "Mine" }), definition("pin", { label: "Later" })],
    });
    expect(settings.pinTags).toHaveLength(1);
    expect(settings.pinTags[0]?.label).toBe("Mine");
  });

  it("keeps pin while cutting a hand-edited list down to the limit", () => {
    const many = Array.from({ length: MAX_PIN_TAGS + 3 }, (_, index) => definition(`c${index}`));
    const pinTags = decodeServerSettings({ pinTags: many }).pinTags;
    expect(pinTags).toHaveLength(MAX_PIN_TAGS);
    expect(pinTags.at(-1)?.slug).toBe("pin");
    expect(pinTags[0]?.slug).toBe("c0");
  });

  it("keeps a hand-edited or newer class whose fields this build cannot read", () => {
    const pinTags = decodeServerSettings({
      pinTags: [
        definition("deploys", {
          label: "",
          description: "x".repeat(300),
          icon: "Not An Icon",
          color: "teal-9",
          countMode: "some",
          alert: "loud",
          autoAdd: "yes",
        }),
      ],
    }).pinTags;
    expect(pinTags[0]).toEqual({
      ...definition("deploys"),
      label: "deploys",
      description: "x".repeat(200),
      icon: "pin",
      color: "gray",
      countMode: "total",
      alert: "normal",
      autoAdd: false,
    });
    const roundTrip = decodeServerSettings(encodeServerSettings(decodeServerSettings({ pinTags })));
    expect(roundTrip.pinTags[0]?.slug).toBe("deploys");
  });

  it("still drops a class whose slug is not one", () => {
    const pinTags = decodeServerSettings({ pinTags: [definition("Not A Slug")] }).pinTags;
    expect(pinTags.map((tag) => tag.slug)).toEqual(["pin"]);
  });

  it("falls back to the presets when the value is not a list", () => {
    expect(decodeServerSettings({ pinTags: "incident" }).pinTags).toEqual(DEFAULT_PIN_TAGS);
  });

  it("survives an encode and decode round trip", () => {
    const settings = decodeServerSettings({});
    const encoded = encodeServerSettings(settings);
    expect(decodeServerSettings(encoded).pinTags).toEqual(DEFAULT_PIN_TAGS);
  });

  it("takes a whole list in a patch and refuses one past the limit", () => {
    const decodePatch = Schema.decodeUnknownExit(ServerSettingsPatch);
    expect(Exit.isSuccess(decodePatch({ pinTags: [definition("deploys")] }))).toBe(true);
    const tooMany = Array.from({ length: MAX_PIN_TAGS + 1 }, (_, index) => definition(`c${index}`));
    expect(Exit.isFailure(decodePatch({ pinTags: tooMany }))).toBe(true);
  });

  it("takes a full patch only when pin is one of its classes", () => {
    const decodePatch = Schema.decodeUnknownExit(ServerSettingsPatch);
    const custom = (count: number) =>
      Array.from({ length: count }, (_, index) => definition(`c${index}`));
    expect(Exit.isFailure(decodePatch({ pinTags: custom(MAX_PIN_TAGS) }))).toBe(true);
    expect(
      Exit.isSuccess(decodePatch({ pinTags: [...custom(MAX_PIN_TAGS - 1), definition("pin")] })),
    ).toBe(true);
    expect(Exit.isSuccess(decodePatch({ pinTags: custom(MAX_PIN_TAGS - 1) }))).toBe(true);
  });
});

describe("ClientSettings.sidebarSearchBar", () => {
  it("is off by default", () => {
    expect(decodeClientSettings({}).sidebarSearchBar).toBe(false);
  });
});

describe("thread.pin", () => {
  const base = { type: "thread.pin", commandId: "command-1", threadId: "thread-1" };

  it("decodes an older client's command with no pin classes", () => {
    const exit = decodeCommand(base);
    expect(Exit.isSuccess(exit) && exit.value.type === "thread.pin" && exit.value.pinTags).toBe(
      undefined,
    );
  });

  it("carries a plain pin and a class", () => {
    for (const pinTags of [[], ["incident"]]) {
      const exit = decodeCommand({ ...base, pinTags });
      expect(
        Exit.isSuccess(exit) && exit.value.type === "thread.pin" && exit.value.pinTags,
      ).toEqual(pinTags);
    }
  });

  it("refuses a slug that is not a pin class", () => {
    expect(Exit.isFailure(decodeCommand({ ...base, pinTags: ["Not A Slug"] }))).toBe(true);
  });

  it("refuses more than one class", () => {
    expect(Exit.isFailure(decodeCommand({ ...base, pinTags: ["incident", "focus"] }))).toBe(true);
  });
});

describe("effectivePinClass", () => {
  const pinnedAt = "2026-12-01T00:00:00.000Z";

  it("is null for an unpinned thread", () => {
    expect(effectivePinClass({ pinnedAt: null, tags: ["pin:focus"] }, DEFAULT_PIN_TAGS)).toBe(null);
  });

  it("keeps a class the thread's own catalog has", () => {
    expect(effectivePinClass({ pinnedAt, tags: ["pin:focus"] }, DEFAULT_PIN_TAGS)).toBe("focus");
  });

  it("reads a class its own catalog removed, or an unknown catalog, as pin", () => {
    const withoutFocus = DEFAULT_PIN_TAGS.filter((tag) => tag.slug !== "focus");
    expect(effectivePinClass({ pinnedAt, tags: ["pin:focus"] }, withoutFocus)).toBe("pin");
    expect(effectivePinClass({ pinnedAt, tags: ["pin:focus"] }, undefined)).toBe("pin");
  });

  it("takes the first of several stored classes", () => {
    expect(
      effectivePinClass({ pinnedAt, tags: ["pin:follow-up", "pin:incident"] }, DEFAULT_PIN_TAGS),
    ).toBe("follow-up");
  });
});

describe("pinTagSlugs", () => {
  const pinnedAt = "2026-12-01T00:00:00.000Z";

  it("is empty for an unpinned thread, even with stale pin tags", () => {
    expect(pinTagSlugs({ pinnedAt: null, tags: [pinTagOf("incident")] })).toEqual([]);
    expect(pinTagSlugs({ tags: [] })).toEqual([]);
  });

  it("reads a pinned thread with no class as pin", () => {
    expect(pinTagSlugs({ pinnedAt, tags: ["backgrounded"] })).toEqual(["pin"]);
  });

  it("lists classes in tag order, once each, skipping malformed ones", () => {
    expect(
      pinTagSlugs({
        pinnedAt,
        tags: ["pin:focus", "pin:Bad Slug", "orchestrator", "pin:incident", "pin:focus"],
      }),
    ).toEqual(["focus", "incident"]);
  });
});

describe("withPinTags", () => {
  it("replaces pin classes and keeps other tags", () => {
    expect(withPinTags(["a", "pin:focus", "b"], ["incident"])).toEqual(["a", "b", "pin:incident"]);
  });

  it("stores a plain pin as no pin tag", () => {
    expect(withPinTags(["pin:focus"], [])).toEqual([]);
    expect(withPinTags(["pin:focus"], ["pin"])).toEqual([]);
  });
});
