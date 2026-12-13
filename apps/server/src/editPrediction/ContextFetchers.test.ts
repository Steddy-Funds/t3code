import { describe, expect, it } from "@effect/vitest";

import { capToTokens, globMatches, isSecretShaped } from "./ContextFetchers.ts";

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
