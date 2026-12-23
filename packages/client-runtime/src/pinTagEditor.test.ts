import {
  DEFAULT_PIN_TAGS,
  MAX_PIN_TAGS,
  PIN_TAG_LABEL_MAX_LENGTH,
  PIN_TAG_SLUG_MAX_LENGTH,
  PLAIN_PIN_TAG_DEFINITION,
  type PinTagDefinition,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canAddPinTag,
  canDeletePinTag,
  canRemind,
  duplicatePinTag,
  isDefaultPinTagCatalog,
  movePinTag,
  newPinTagDefinition,
  pinTagScopeState,
  pinTagSlugProblem,
  replacePinTag,
  slugFromLabel,
} from "./pinTagEditor.ts";

const tag = (slug: string, fields: Partial<PinTagDefinition> = {}): PinTagDefinition => ({
  ...PLAIN_PIN_TAG_DEFINITION,
  slug,
  label: slug,
  ...fields,
});

const slugs = (catalog: ReadonlyArray<PinTagDefinition>) =>
  catalog.map((definition) => definition.slug);

describe("slugFromLabel", () => {
  it.each([
    ["Customer Escalations!", "customer-escalations"],
    ["incident", "incident"],
    ["  Needs   Review  ", "needs-review"],
    ["a___b---c", "a-b-c"],
    ["--edge--", "edge"],
    ["v2 Launch", "v2-launch"],
    ["!!!", ""],
    ["", ""],
  ])("turns %j into %j", (label, slug) => {
    expect(slugFromLabel(label)).toBe(slug);
  });

  it("lowercases", () => {
    expect(slugFromLabel("LOUD Words")).toBe("loud-words");
  });

  it("turns each run of characters outside a-z and 0-9 into one dash", () => {
    expect(slugFromLabel("a & b / c")).toBe("a-b-c");
    expect(slugFromLabel("a.b,c;d")).toBe("a-b-c-d");
  });

  it("drops accents and symbols that have no a-z form", () => {
    expect(slugFromLabel("Café")).toBe("cafe");
    expect(slugFromLabel("日本語")).toBe("");
  });

  it("caps the slug at 32 characters", () => {
    const slug = slugFromLabel("x".repeat(60));
    expect(slug).toBe("x".repeat(PIN_TAG_SLUG_MAX_LENGTH));
  });

  it("never ends in a dash when the cap lands on one", () => {
    // Character 32 is the space, so the cut leaves a trailing dash that is then trimmed.
    const label = `${"a".repeat(PIN_TAG_SLUG_MAX_LENGTH - 1)} bbbb`;
    const slug = slugFromLabel(label);
    expect(slug).toBe("a".repeat(PIN_TAG_SLUG_MAX_LENGTH - 1));
    expect(slug.endsWith("-")).toBe(false);
  });

  it("always gives a slug that pinTagSlugProblem accepts, or an empty one", () => {
    for (const label of ["Hello World", "  ", "a--b", "Ünï Cödé", "9 lives", "-", "x".repeat(80)]) {
      const problem = pinTagSlugProblem(slugFromLabel(label), []);
      expect(problem === null || problem === "empty").toBe(true);
    }
  });
});

describe("pinTagSlugProblem", () => {
  const catalog = [tag("incident"), tag("pin")];

  it("is empty for an empty slug", () => {
    expect(pinTagSlugProblem("", catalog)).toBe("empty");
  });

  it.each(["Incident", "has space", "-lead", "trail-", "double--dash", "under_score", "dot.dot"])(
    "is invalid for %j",
    (slug) => {
      expect(pinTagSlugProblem(slug, catalog)).toBe("invalid");
    },
  );

  it("is invalid for a slug longer than 32 characters", () => {
    expect(pinTagSlugProblem("a".repeat(PIN_TAG_SLUG_MAX_LENGTH + 1), catalog)).toBe("invalid");
    expect(pinTagSlugProblem("a".repeat(PIN_TAG_SLUG_MAX_LENGTH), catalog)).toBeNull();
  });

  it("is taken for a slug already in the catalog, including pin", () => {
    expect(pinTagSlugProblem("incident", catalog)).toBe("taken");
    expect(pinTagSlugProblem("pin", catalog)).toBe("taken");
  });

  it("reports invalid before taken", () => {
    expect(pinTagSlugProblem("Incident", catalog)).toBe("invalid");
  });

  it.each(["escalation", "q3", "follow-up", "a-b-c-1"])("accepts %j", (slug) => {
    expect(pinTagSlugProblem(slug, catalog)).toBeNull();
  });
});

describe("newPinTagDefinition", () => {
  it("starts as a gray tag icon that counts all, with a normal default-sound alert and no repeat", () => {
    expect(newPinTagDefinition("Escalation", "escalation")).toEqual({
      slug: "escalation",
      label: "Escalation",
      description: "",
      icon: "tag",
      color: "gray",
      animation: "none",
      countMode: "total",
      autoAdd: false,
      alert: "normal",
      sound: "default",
      remind: "off",
    });
  });
});

describe("canAddPinTag", () => {
  const catalogOf = (size: number) => Array.from({ length: size }, (_, index) => tag(`t${index}`));

  it("allows a list below the limit", () => {
    expect(canAddPinTag(catalogOf(0))).toBe(true);
    expect(canAddPinTag(catalogOf(MAX_PIN_TAGS - 1))).toBe(true);
  });

  it("refuses at 12", () => {
    expect(MAX_PIN_TAGS).toBe(12);
    expect(canAddPinTag(catalogOf(12))).toBe(false);
    expect(canAddPinTag(catalogOf(13))).toBe(false);
  });
});

describe("canDeletePinTag", () => {
  it("refuses only the plain pin class", () => {
    expect(canDeletePinTag(tag("pin"))).toBe(false);
    expect(canDeletePinTag(tag("incident"))).toBe(true);
    expect(canDeletePinTag(tag("pinned"))).toBe(true);
    expect(canDeletePinTag(tag("pin", { label: "Renamed" }))).toBe(false);
  });
});

describe("canRemind", () => {
  it.each([
    ["quiet", "default", false],
    ["quiet", "chime", false],
    ["normal", "none", false],
    ["urgent", "none", false],
    ["quiet", "none", false],
    ["normal", "default", true],
    ["urgent", "default", true],
    ["normal", "bell", true],
    ["urgent", "knock", true],
  ] as const)("a %s alert with sound %s reminds: %s", (alert, sound, expected) => {
    expect(canRemind({ alert, sound })).toBe(expected);
  });
});

describe("replacePinTag", () => {
  it("swaps the class with the same slug and keeps the order", () => {
    const catalog = [tag("a"), tag("b"), tag("c")];
    const next = replacePinTag(catalog, tag("b", { label: "Bee" }));
    expect(next.map((definition) => definition.label)).toEqual(["a", "Bee", "c"]);
  });

  it("leaves the list as it was when no class has that slug", () => {
    const catalog = [tag("a"), tag("b")];
    expect(replacePinTag(catalog, tag("z"))).toEqual(catalog);
  });

  it("does not change its input", () => {
    const catalog = [tag("a"), tag("b")];
    replacePinTag(catalog, tag("a", { label: "Changed" }));
    expect(catalog[0]!.label).toBe("a");
  });
});

describe("movePinTag", () => {
  const catalog = [tag("a"), tag("b"), tag("c"), tag("d")];

  it("moves a class down to the slot of another", () => {
    expect(slugs(movePinTag(catalog, "a", "c"))).toEqual(["b", "c", "a", "d"]);
  });

  it("moves a class up to the slot of another", () => {
    expect(slugs(movePinTag(catalog, "d", "b"))).toEqual(["a", "d", "b", "c"]);
  });

  it("swaps neighbours", () => {
    expect(slugs(movePinTag(catalog, "a", "b"))).toEqual(["b", "a", "c", "d"]);
    expect(slugs(movePinTag(catalog, "c", "b"))).toEqual(["a", "c", "b", "d"]);
  });

  it("moves to the very end and the very start", () => {
    expect(slugs(movePinTag(catalog, "a", "d"))).toEqual(["b", "c", "d", "a"]);
    expect(slugs(movePinTag(catalog, "d", "a"))).toEqual(["d", "a", "b", "c"]);
  });

  it("returns the same list for the same slug", () => {
    expect(movePinTag(catalog, "b", "b")).toBe(catalog);
  });

  it("returns the same list for an unknown slug on either side", () => {
    expect(movePinTag(catalog, "zzz", "b")).toBe(catalog);
    expect(movePinTag(catalog, "b", "zzz")).toBe(catalog);
    expect(movePinTag(catalog, "yyy", "zzz")).toBe(catalog);
  });

  it("does not change its input and keeps every class", () => {
    const moved = movePinTag(catalog, "a", "d");
    expect(slugs(catalog)).toEqual(["a", "b", "c", "d"]);
    expect([...slugs(moved)].sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("isDefaultPinTagCatalog", () => {
  it("is true for the defaults, also as a copy", () => {
    expect(isDefaultPinTagCatalog(DEFAULT_PIN_TAGS)).toBe(true);
    expect(isDefaultPinTagCatalog(DEFAULT_PIN_TAGS.map((definition) => ({ ...definition })))).toBe(
      true,
    );
  });

  it("is false once a field, the order or the length differs", () => {
    expect(
      isDefaultPinTagCatalog(
        DEFAULT_PIN_TAGS.map((definition, index) =>
          index === 0 ? { ...definition, label: "Changed" } : definition,
        ),
      ),
    ).toBe(false);
    expect(isDefaultPinTagCatalog([...DEFAULT_PIN_TAGS].toReversed())).toBe(false);
    expect(isDefaultPinTagCatalog(DEFAULT_PIN_TAGS.slice(1))).toBe(false);
    expect(isDefaultPinTagCatalog([])).toBe(false);
  });
});

describe("pinTagScopeState", () => {
  const environment = (
    environmentId: string,
    catalog: ReadonlyArray<PinTagDefinition>,
    supportsPinTags = true,
  ) => ({ environmentId, label: environmentId.toUpperCase(), supportsPinTags, catalog });

  const mine = [tag("a"), tag("pin")];
  const other = [tag("b"), tag("pin")];

  const difference = (
    label: string,
    fields: Partial<{
      onlyThere: string[];
      missingThere: string[];
      changed: string[];
      reordered: boolean;
    }> = {},
  ) => ({ label, onlyThere: [], missingThere: [], changed: [], reordered: false, ...fields });
  const otherVsMine = { onlyThere: ["b"], missingThere: ["a"] };

  it("takes the representative's catalog and finds nothing differing when all agree", () => {
    const state = pinTagScopeState([environment("one", mine), environment("two", mine)], "two");
    expect(state).toEqual({ catalog: mine, differing: [], unsupported: [] });
  });

  it("names the supporting environments whose list differs from the representative's", () => {
    const state = pinTagScopeState(
      [environment("one", mine), environment("two", other), environment("three", mine)],
      "one",
    );
    expect(state.catalog).toBe(mine);
    expect(state.differing).toEqual([difference("TWO", otherVsMine)]);
  });

  it("measures the difference against the chosen representative", () => {
    const environments = [environment("one", mine), environment("two", other)];
    expect(pinTagScopeState(environments, "two")).toMatchObject({
      catalog: other,
      differing: [difference("ONE", { onlyThere: ["a"], missingThere: ["b"] })],
    });
  });

  it("compares lists by value, not identity", () => {
    const state = pinTagScopeState(
      [
        environment("one", mine),
        environment(
          "two",
          mine.map((definition) => ({ ...definition })),
        ),
      ],
      "one",
    );
    expect(state.differing).toEqual([]);
  });

  it("says what differs: classes only there, classes missing there, changed classes, or a new order", () => {
    const environments = [
      environment("one", mine),
      environment("reordered", [...mine].toReversed()),
      environment("edited", [tag("a", { label: "Edited" }), tag("pin")]),
      environment("longer", [...mine, tag("c")]),
    ];
    expect(pinTagScopeState(environments, "one").differing).toEqual([
      difference("REORDERED", { reordered: true }),
      difference("EDITED", { changed: ["a"] }),
      difference("LONGER", { onlyThere: ["c"] }),
    ]);
  });

  it("reports each kind of difference together, in list order", () => {
    const shown = [tag("a"), tag("b"), tag("c"), tag("pin")];
    const there = [tag("pin"), tag("c", { label: "C!" }), tag("a"), tag("z"), tag("y")];
    expect(
      pinTagScopeState([environment("one", shown), environment("two", there)], "one").differing,
    ).toEqual([
      difference("TWO", {
        onlyThere: ["z", "y"],
        missingThere: ["b"],
        changed: ["c"],
        reordered: true,
      }),
    ]);
  });

  it("does not call a missing or extra class a reorder", () => {
    const shown = [tag("a"), tag("b"), tag("pin")];
    const there = [tag("a"), tag("x"), tag("pin")];
    expect(
      pinTagScopeState([environment("one", shown), environment("two", there)], "one").differing,
    ).toEqual([difference("TWO", { onlyThere: ["x"], missingThere: ["b"] })]);
  });

  it("falls back to the first supporting environment when the representative is null or unknown", () => {
    const environments = [
      environment("old", other, false),
      environment("one", mine),
      environment("two", other),
    ];
    for (const representativeId of [null, "missing"]) {
      const state = pinTagScopeState(environments, representativeId);
      expect(state.catalog).toBe(mine);
      expect(state.differing).toEqual([difference("TWO", otherVsMine)]);
    }
  });

  it("falls back to the first supporting environment when the representative cannot store pin tags", () => {
    const state = pinTagScopeState(
      [environment("old", other, false), environment("one", mine)],
      "old",
    );
    expect(state.catalog).toBe(mine);
    expect(state.differing).toEqual([]);
    expect(state.unsupported).toEqual(["OLD"]);
  });

  it("lists the environments without support and leaves them out of the comparison", () => {
    const state = pinTagScopeState(
      [environment("one", mine), environment("old", other, false), environment("older", [], false)],
      "one",
    );
    expect(state.differing).toEqual([]);
    expect(state.unsupported).toEqual(["OLD", "OLDER"]);
  });

  it("shows the defaults, with nothing differing, when no environment supports pin tags", () => {
    const state = pinTagScopeState(
      [environment("old", other, false), environment("older", mine, false)],
      "old",
    );
    expect(state.catalog).toBe(DEFAULT_PIN_TAGS);
    expect(state.differing).toEqual([]);
    expect(state.unsupported).toEqual(["OLD", "OLDER"]);
  });

  it("shows the defaults for no environments at all", () => {
    expect(pinTagScopeState([], null)).toEqual({
      catalog: DEFAULT_PIN_TAGS,
      differing: [],
      unsupported: [],
    });
  });
});

describe("duplicatePinTag", () => {
  it("puts the copy after the original under the first free number", () => {
    const catalog = [tag("later"), tag("later-2"), tag("last")];
    const copied = duplicatePinTag(catalog, "later");
    expect(copied?.slug).toBe("later-3");
    expect(slugs(copied!.catalog)).toEqual(["later", "later-3", "later-2", "last"]);
    expect(copied!.catalog[1]?.label).toBe("later 3");
  });

  it("keeps a copy of the longest name within the limits", () => {
    const slug = "a".repeat(PIN_TAG_SLUG_MAX_LENGTH);
    const copy = duplicatePinTag([tag(slug, { label: "b".repeat(PIN_TAG_LABEL_MAX_LENGTH) })], slug)
      ?.catalog[1];
    expect(copy?.slug).toHaveLength(PIN_TAG_SLUG_MAX_LENGTH);
    expect(copy?.label).toHaveLength(PIN_TAG_LABEL_MAX_LENGTH);
  });

  it("refuses once the list is full", () => {
    const full = Array.from({ length: MAX_PIN_TAGS }, (_, index) => tag(`tag-${index}`));
    expect(duplicatePinTag(full, "tag-0")).toBeNull();
  });
});
