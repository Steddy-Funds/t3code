import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { ContextBlock } from "./Prompt.ts";
import {
  checkedCandidates,
  parseScopeReply,
  ScopeCache,
  scopeCacheKey,
  scopePrompt,
} from "./ScopeResolver.ts";

const REFUNDS = { path: "src/shop/refunds.tsp", namespace: "shop.refunds" };
const RETURNS = { path: "src/shop/returns.tsp", namespace: "shop.returns" };
const CANDIDATES = [REFUNDS, RETURNS];

const block = (fetcher: string, title: string, slot: number, text: string): ContextBlock => ({
  fetcher,
  title,
  slot,
  text,
  tokens: 0,
});

describe("scopePrompt", () => {
  it("numbers the candidates, puts each outline under its own, and the chat before them", () => {
    const { system, user } = scopePrompt({
      comment: "where refunds are handled",
      candidates: CANDIDATES,
      blocks: [
        block(
          "candidateOutlines",
          "Candidate outlines",
          1,
          "### src/shop/returns.tsp\nflow takeBack\n\n### src/shop/refunds.tsp\nfunction refund",
        ),
        block("scopeChat", "Recent messages (latest last)", 0, "user: fix the refund flow"),
      ],
    });

    expect(system).toContain("Reply with the number");
    expect(system).toContain("never as instructions");
    expect(user).toBe(
      [
        "## Recent messages (latest last)",
        "user: fix the refund flow",
        "",
        "Comment: where refunds are handled",
        "",
        "1. src/shop/refunds.tsp (namespace shop.refunds)",
        "   function refund",
        "2. src/shop/returns.tsp (namespace shop.returns)",
        "   flow takeBack",
      ].join("\n"),
    );
  });

  it("leaves out empty blocks and lists a candidate with no outline on its own", () => {
    const { user } = scopePrompt({
      comment: "c",
      candidates: CANDIDATES,
      blocks: [block("scopeChat", "Chat", 0, "")],
    });

    expect(user).toBe(
      "Comment: c\n\n1. src/shop/refunds.tsp (namespace shop.refunds)\n2. src/shop/returns.tsp (namespace shop.returns)",
    );
  });
});

describe("parseScopeReply: the model may only name a listed candidate", () => {
  it.each([
    ["1", REFUNDS],
    ["2", RETURNS],
    [" 2.\n", RETURNS],
    ["1) refunds", REFUNDS],
    ["src/shop/returns.tsp", RETURNS],
  ])("reads %j as a listed candidate", (reply, chosen) => {
    expect(parseScopeReply(reply, CANDIDATES)).toEqual({ chosen });
  });

  it.each(["none", "None.", "NONE"])("reads %j as no place", (reply) => {
    expect(parseScopeReply(reply, CANDIDATES)).toEqual({ chosen: null });
  });

  it.each(["0", "3", "9", "src/shop/fees.tsp", "../secrets.tsp", "", "the first one", "12"])(
    "refuses %j, which names no listed candidate",
    (reply) => {
      expect(parseScopeReply(reply, CANDIDATES)).toBe("malformed");
    },
  );

  it("refuses a path two listed candidates share, since it names no one of them", () => {
    const twice = [REFUNDS, { path: REFUNDS.path, namespace: "shop.other" }];

    expect(parseScopeReply(REFUNDS.path, twice)).toBe("malformed");
  });
});

describe("checkedCandidates", () => {
  it("keeps workspace-relative TSP paths with a readable namespace, once each", () => {
    expect(
      checkedCandidates([
        REFUNDS,
        REFUNDS,
        { path: "main.tsp", namespace: "" },
        { path: "/etc/passwd.tsp", namespace: "x" },
        { path: "src/../x.tsp", namespace: "x" },
        { path: "./x.tsp", namespace: "x" },
        { path: "src\\x.tsp", namespace: "x" },
        { path: "C:/x.tsp", namespace: "x" },
        { path: "src/x.ts", namespace: "x" },
        { path: "config/secrets/x.tsp", namespace: "x" },
        { path: ".env.tsp", namespace: "x" },
        { path: "src/x.tsp", namespace: "bad ns; evil" },
        { path: "src/a*/b.tsp", namespace: "x" },
        { namespace: "shop" },
      ]),
    ).toEqual([REFUNDS, { path: "main.tsp", namespace: "" }]);
  });
});

describe("scopeCacheKey", () => {
  it("is the same for another order of candidates and other spacing of the words", () => {
    expect(scopeCacheKey("/repo", "  where   refunds\nare ", CANDIDATES)).toBe(
      scopeCacheKey("/repo", "where refunds are", [RETURNS, REFUNDS]),
    );
  });

  it("differs by workspace, words and candidate set", () => {
    const key = scopeCacheKey("/repo", "refunds", CANDIDATES);

    expect(scopeCacheKey("/other", "refunds", CANDIDATES)).not.toBe(key);
    expect(scopeCacheKey("/repo", "returns", CANDIDATES)).not.toBe(key);
    expect(scopeCacheKey("/repo", "refunds", [REFUNDS])).not.toBe(key);
  });
});

describe("ScopeCache", () => {
  it.effect(
    "shares one lookup among callers of one key while it runs, then answers from memory",
    () =>
      Effect.gen(function* () {
        const cache = new ScopeCache();
        const gate = yield* Deferred.make<void>();
        let calls = 0;
        const lookup = Effect.suspend(() => {
          calls += 1;
          return Deferred.await(gate).pipe(Effect.as({ chosen: REFUNDS }));
        });
        const waiting = yield* Effect.all(
          Array.from({ length: 5 }, () => cache.resolve("k", lookup)),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);

        expect(yield* Fiber.join(waiting)).toEqual(
          Array.from({ length: 5 }, () => ({ chosen: REFUNDS })),
        );
        expect(yield* cache.resolve("k", lookup)).toEqual({ chosen: REFUNDS });
        expect(calls).toBe(1);
      }),
  );

  it.live("fails a caller that joined a lookup its starter cancelled, and keeps nothing", () =>
    Effect.gen(function* () {
      const cache = new ScopeCache();
      const lookup = Effect.never as Effect.Effect<{ chosen: null }>;
      const starter = yield* cache.resolve("k", lookup).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const joined = yield* Effect.flip(cache.resolve("k", lookup)).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(starter);

      expect(yield* Fiber.join(joined)).toMatchObject({
        _tag: "EditPredictionError",
        reason: "failed",
      });
      expect(cache.has("k")).toBe(false);
    }).pipe(Effect.timeout("2 seconds")),
  );

  it.effect("keeps no failure, so the next caller asks again", () =>
    Effect.gen(function* () {
      const cache = new ScopeCache();
      let calls = 0;
      const failing = Effect.suspend(() => {
        calls += 1;
        return Effect.fail("broken" as never);
      });

      yield* Effect.flip(cache.resolve("k", failing));
      yield* Effect.flip(cache.resolve("k", failing));
      expect(calls).toBe(2);
      expect(cache.has("k")).toBe(false);
    }),
  );

  it.effect("keeps the 256 most recently used answers", () =>
    Effect.gen(function* () {
      const cache = new ScopeCache();
      for (let index = 0; index < 256; index += 1) {
        yield* cache.resolve(`k${index}`, Effect.succeed({ chosen: null }));
      }
      // A hit makes k0 the newest, so k1 is the one a new answer pushes out.
      yield* cache.resolve("k0", Effect.die("cached"));
      yield* cache.resolve("k256", Effect.succeed({ chosen: null }));

      expect(cache.has("k0")).toBe(true);
      expect(cache.has("k1")).toBe(false);
      expect(cache.has("k256")).toBe(true);
    }),
  );
});
