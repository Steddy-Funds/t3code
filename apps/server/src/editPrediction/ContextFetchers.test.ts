import { describe, expect, it } from "@effect/vitest";

import {
  capToTokens,
  fetchersFor,
  formatSection,
  globMatches,
  isSecretShaped,
  type TspFileContext,
} from "./ContextFetchers.ts";

describe("globMatches", () => {
  it.each([
    ["**/*.tsp", "pay.tsp", true],
    ["**/*.tsp", "shop/payments/pay.tsp", true],
    ["**/*.tsp", "pay.tspx", false],
    ["*.tsp", "pay.tsp", true],
    ["*.tsp", "shop/pay.tsp", false],
    ["src/?.tsp", "src/a.tsp", true],
    ["src/?.tsp", "src/ab.tsp", false],
    ["shop/**", "shop/a/b.tsp", true],
    // The dot is a dot, not any character.
    ["pay.tsp", "payXtsp", false],
  ])("%s against %s is %s", (pattern, path, expected) => {
    expect(globMatches(pattern, path)).toBe(expected);
  });
});

describe("isSecretShaped", () => {
  it.each([
    ".env",
    ".env.local",
    ".envrc",
    ".env-production",
    "config/.env",
    "certs/a.pem",
    "secrets/x.tsp",
    "a\\.ssh\\config",
  ])("%s is never sent to a model", (path) => {
    expect(isSecretShaped(path)).toBe(true);
  });

  it.each(["environment.tsp", "src/pay.tsp", "keys.tsp", "notsecrets/x.tsp"])(
    "%s is ordinary code",
    (path) => {
      expect(isSecretShaped(path)).toBe(false);
    },
  );
});

describe("capToTokens", () => {
  it("returns text under the cap untouched", () => {
    expect(capToTokens("short", 10)).toBe("short");
  });

  it("cuts at a line break near the cap", () => {
    const text = ["a".repeat(30), "b".repeat(30), "c".repeat(30)].join("\n");
    // 10 tokens is 40 characters: the break after the first line is the last one inside it.
    expect(capToTokens(text, 10)).toBe("a".repeat(30));
  });

  it("cuts mid-line when no line break is close", () => {
    expect(capToTokens("x".repeat(100), 10)).toBe("x".repeat(40));
  });
});

describe("formatSection", () => {
  // Two marker sections, as TSP's L12b reports them: each range ends where the next starts.
  const CONTEXT: TspFileContext = {
    namespace: "shop.contracts",
    siblings: [{ kind: "record", signature: "record Fee(amount: int)" }],
    scopeFiles: [{ uri: "file:///repo/src/shop/folder.tspx", imports: ["money"] }],
    settingsInForce: { currency: "usd" },
    sections: [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
        placement: {
          source: "marker",
          path: "src/shop/payments/pay.tsp",
          namespace: "shop.payments",
        },
      },
      {
        range: { start: { line: 2, character: 0 }, end: { line: 4, character: 11 } },
        placement: {
          source: "marker",
          path: "src/shop/contracts/fees.tsp",
          namespace: "shop.contracts",
        },
      },
    ],
  };

  it("names the caret's section, its namespace, its names and the scope in force", () => {
    expect(formatSection(CONTEXT, { line: 3, character: 4 }).split("\n")).toEqual([
      "lines 3-5: marker src/shop/contracts/fees.tsp shop.contracts",
      "namespace shop.contracts",
      "record record Fee(amount: int)",
      "src/shop/folder.tspx: imports money;",
      "settings in force: currency = usd",
    ]);
  });

  it("gives a boundary to the section that starts there, and ends the first before it", () => {
    expect(formatSection(CONTEXT, { line: 2, character: 0 })).toContain(
      "lines 3-5: marker src/shop/contracts/fees.tsp",
    );
    expect(formatSection(CONTEXT, { line: 1, character: 9 })).toContain(
      "lines 1-2: marker src/shop/payments/pay.tsp shop.payments",
    );
  });

  it("falls back to the document's placement when no section is reported", () => {
    const text = formatSection(
      { namespace: "shop", placement: { source: "evidence", path: "src/shop/a.tsp" } },
      { line: 0, character: 0 },
    );
    expect(text.split("\n")[0]).toBe("evidence src/shop/a.tsp");
  });

  it("is empty when the server answered nothing", () => {
    expect(formatSection(undefined, { line: 0, character: 0 })).toBe("");
  });
});

describe("fetchersFor", () => {
  const ids = (when: "onOpen" | "perRequest", scratch: boolean) =>
    fetchersFor(when, "tsp", scratch).map((row) => row.id);

  it("gives a block its caret's section in place of the first section's namespace and scope", () => {
    expect(ids("onOpen", true)).not.toContain("namespace");
    expect(ids("onOpen", true)).not.toContain("scopeChain");
    expect(ids("perRequest", true)).toEqual(["section", "history", "cursor"]);
  });

  it("leaves a file's rows as they were", () => {
    expect(ids("onOpen", false)).toContain("namespace");
    expect(ids("onOpen", false)).toContain("scopeChain");
    expect(ids("perRequest", false)).toEqual(["history", "cursor"]);
  });
});
