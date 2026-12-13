import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_PIN_TAGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { pinLandingClass, revealedPinPicks } from "./pinChipReveal";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-02T00:00:00.000Z";
const catalogs = new Map([[environmentId, DEFAULT_PIN_TAGS]]);

function pinned(id: string, tags: ReadonlyArray<string> = []): EnvironmentThreadShell {
  const thread = makeThreadShellFixture({
    environmentId,
    id: ThreadId.make(id),
    title: id,
    pinnedAt: NOW,
  });
  return { ...thread, source: { ...thread.source, tags } };
}

describe("pinLandingClass", () => {
  it("reads the sent class, the kept class of a pinned thread, else plain", () => {
    const thread = pinned("focus", ["pin:focus"]);
    expect(pinLandingClass(thread, ["incident"], catalogs)).toBe("incident");
    expect(pinLandingClass(thread, [], catalogs)).toBe("pin");
    expect(pinLandingClass(thread, undefined, catalogs)).toBe("focus");
    expect(pinLandingClass({ ...thread, pinnedAt: null }, undefined, catalogs)).toBe("pin");
  });

  it("reads a class the node lacks as plain", () => {
    expect(pinLandingClass(pinned("x"), ["unknown"], catalogs)).toBe("pin");
    expect(pinLandingClass(pinned("x"), ["focus"], new Map())).toBe("pin");
  });
});

describe("revealedPinPicks", () => {
  const input = {
    catalogs,
    seen: {},
    backgroundedShelfEnabled: true,
    now: NOW,
  };

  it("adds the class to what shows, so the new pin never lands out of sight", () => {
    expect(
      revealedPinPicks({
        ...input,
        shells: [pinned("incident", ["pin:incident"]), pinned("plain")],
        picked: ["incident"],
        slug: "pin",
      }),
    ).toEqual(["incident", "pin"]);
  });

  it("fixes the default picks when the class already shows, and writes nothing once picked", () => {
    const shells = [pinned("incident", ["pin:incident"])];
    expect(revealedPinPicks({ ...input, shells, picked: null, slug: "incident" })).toEqual([
      "incident",
    ]);
    expect(revealedPinPicks({ ...input, shells, picked: ["incident"], slug: "incident" })).toBe(
      null,
    );
  });

  it("opens the first pin's class when nothing is pinned yet", () => {
    expect(revealedPinPicks({ ...input, shells: [], picked: null, slug: "focus" })).toEqual([
      "focus",
    ]);
  });
});
