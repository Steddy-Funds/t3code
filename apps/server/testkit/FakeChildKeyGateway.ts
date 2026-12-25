import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fake answers without a service
import * as NodeCrypto from "node:crypto";

export const FAKE_CHILD_GATEWAY_URL = "https://gateway.example.test";
export const FAKE_AGENTS_KEY = "fake-agents-key-0123456789";
export const FAKE_SPARE_KEY = "fake-spare-key-0123456789";
export const FAKE_USER_KEY = "fake-user-key-0123456789";

const PATH = "/v1/budgets/keys";
const CHILD_KEY = /^sk-t3c-[0-9a-f]{32}$/;

const Terms = Schema.Struct({
  key_sha256: Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64}$/)),
  label: Schema.optional(Schema.String),
  cap_usd: Schema.NullOr(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  expires_at: Schema.DateTimeUtcFromString,
  ended: Schema.Boolean,
});
const decodeTerms = Schema.decodeUnknownOption(Schema.fromJsonString(Terms), {
  onExcessProperty: "error",
});
const encodeAnswer = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface Tokens {
  readonly input: number;
  readonly cached_input: number;
  readonly cache_write_5m: number;
  readonly cache_write_1h: number;
  readonly output: number;
}

interface Child {
  readonly id: string;
  readonly parent: string;
  readonly keySha256: string;
  label: string;
  capUsd: number | null;
  expiresAt: number;
  ended: boolean;
  usedUsd: number;
  calls: number;
  underWayUsd: number;
  tokens: Tokens;
  unpriced: ReadonlyArray<string>;
  refused: number;
  countingSince: number;
  changedAt: number;
}

export interface FakeCall {
  readonly usd: number;
  readonly tokens?: Partial<Tokens>;
  readonly unpricedModel?: string;
}

type Fault =
  | { readonly _tag: "Down" }
  | { readonly _tag: "Hangs" }
  | { readonly _tag: "LosesAnswers" }
  | { readonly _tag: "Answers"; readonly status: number; readonly body: string };

interface Answer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const NO_TOKENS: Tokens = {
  input: 0,
  cached_input: 0,
  cache_write_5m: 0,
  cache_write_1h: 0,
  output: 0,
};

const NOT_FOUND: Answer = { status: 404, body: "" };

const refusedTerms = (status: number, code: string, message: string): Answer => ({
  status,
  body: { version: 1, error: { code, message, bound: null, asked: null } },
});

const UNKNOWN_KEY = {
  type: "authentication_error",
  code: "child_key_unknown",
  message: "Thread key: the gateway doesn't know this thread's key",
};
const ENDED_KEY = {
  type: "authentication_error",
  code: "child_key_ended",
  message: "Thread key: this thread's key has ended",
};
const KEY_NOT_ALLOWED = {
  type: "permission_error",
  code: "child_key_not_allowed",
  message: "Thread key: a thread's key can't be used for this",
};

const refusedCall = (status: number, error: object, headers = {}): Answer => ({
  status,
  headers: { "x-should-retry": "false", ...headers },
  body: { type: "error", error },
});

const hashOf = (key: string) => NodeCrypto.createHash("sha256").update(key).digest("hex");
const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const makeFakeChildKeyGateway = () => {
  const children = new Map<string, Child>();
  const usedToday = new Map<string, number>();
  let store = 1;
  let changes = 0;
  const gateway = {
    takesChildKeys: true,
    parents: new Set([FAKE_AGENTS_KEY, FAKE_SPARE_KEY]),
    fault: null as Fault | null,
    requests: [] as Array<{
      readonly method: string;
      readonly path: string;
      readonly after: string | null;
      readonly key: string | undefined;
      readonly body: string | null;
      readonly status: number | null;
    }>,
  };

  const touch = (child: Child) => {
    changes += 1;
    child.changedAt = changes;
  };

  const put = (parent: string, id: string, body: string | null, now: number): Answer => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id))
      return refusedTerms(
        400,
        "bad_request",
        "The id must be 1 to 128 letters, digits, - or _, and not the key.",
      );
    const decoded = decodeTerms(body);
    if (decoded._tag === "None")
      return refusedTerms(
        400,
        "bad_request",
        "The body must be a JSON object with the fields of one child key and no others.",
      );
    const terms = decoded.value;
    const keySha256 = terms.key_sha256.toLowerCase();
    const label = terms.label ?? "";
    const known = children.get(id);
    const isTaken = [...children.values()].some(
      (child) => child.id !== id && child.keySha256 === keySha256,
    );
    if (isTaken || (known && (known.parent !== parent || known.keySha256 !== keySha256)))
      return refusedTerms(
        409,
        "id_reused",
        "The id belongs to another key, or the key to another id.",
      );
    const isForgotten = known === undefined || known.expiresAt <= now;
    const child: Child = isForgotten
      ? {
          id,
          parent,
          keySha256,
          label,
          capUsd: null,
          expiresAt: 0,
          ended: false,
          usedUsd: 0,
          calls: 0,
          underWayUsd: 0,
          tokens: NO_TOKENS,
          unpriced: [],
          refused: 0,
          countingSince: now,
          changedAt: 0,
        }
      : known;
    child.label = label;
    child.capUsd = terms.cap_usd;
    child.expiresAt = terms.expires_at.epochMilliseconds;
    child.ended = terms.ended;
    children.set(id, child);
    touch(child);
    return { status: 200, body: { id, used_usd: child.usedUsd } };
  };

  const list = (parent: string, after: string | null, now: number): Answer => {
    const [ofStore, seen] = (after ?? "").split(":").map(Number);
    const isCurrent = ofStore === store && seen !== undefined && seen <= changes;
    const keys = [...children.values()].filter(
      (child) =>
        child.parent === parent && child.expiresAt > now && (!isCurrent || child.changedAt > seen),
    );
    return {
      status: 200,
      body: {
        now: isoOf(now),
        next: `${store}:${changes}`,
        parent: { used_usd_today: usedToday.get(parent) ?? 0 },
        keys: keys.map((child) => ({
          id: child.id,
          label: child.label,
          cap_usd: child.capUsd,
          expires_at: isoOf(child.expiresAt),
          ended: child.ended,
          used_usd: child.usedUsd,
          calls: child.calls,
          tokens: child.tokens,
          unpriced_models: child.unpriced,
          refused: child.refused,
          counting_since: isoOf(child.countingSince),
        })),
      },
    };
  };

  const childOf = (key: string) =>
    [...children.values()].find((child) => child.keySha256 === hashOf(key));

  const answer = (
    method: string,
    url: URL,
    key: string | undefined,
    body: string | null,
    now: number,
  ): Answer => {
    if (!url.pathname.startsWith(PATH) || !gateway.takesChildKeys)
      return { status: 404, body: "404 page not found" };
    if (key !== undefined && CHILD_KEY.test(key))
      return childOf(key) === undefined
        ? { status: 401, body: { error: UNKNOWN_KEY } }
        : { status: 403, body: { error: KEY_NOT_ALLOWED } };
    if (key === undefined || ![...gateway.parents, FAKE_USER_KEY].includes(key))
      return { status: 401, body: { error: "Invalid API key" } };
    if (!gateway.parents.has(key))
      return refusedTerms(403, "child_keys_not_allowed", "This key may not have child keys.");
    if (method === "GET" && url.pathname === PATH)
      return list(key, url.searchParams.get("after"), now);
    const id = url.pathname.slice(PATH.length + 1);
    if (method === "PUT" && id !== "" && !/%2f/i.test(id)) return put(key, id, body, now);
    return NOT_FOUND;
  };

  const startCall = Effect.fnUntraced(function* (key: string, call: FakeCall) {
    const now = yield* Clock.currentTimeMillis;
    const child = childOf(key);
    const refused = (answered: Answer) => ({ answer: answered, finish: () => {} });
    if (CHILD_KEY.test(key)) {
      if (child === undefined) return refused(refusedCall(401, UNKNOWN_KEY));
      if (child.ended || child.expiresAt <= now || !gateway.parents.has(child.parent))
        return refused(refusedCall(401, ENDED_KEY));
      if (child.capUsd !== null && child.usedUsd + child.underWayUsd >= child.capUsd) {
        child.refused += 1;
        touch(child);
        return refused(
          refusedCall(
            429,
            {
              type: "rate_limit_error",
              code: "child_key_spent",
              message: `Thread budget: this thread has used $${child.usedUsd.toFixed(2)} of its $${child.capUsd.toFixed(2)}. It goes on when its budget is raised`,
            },
            { "retry-after": "61" },
          ),
        );
      }
      child.underWayUsd += call.usd;
    } else if (!gateway.parents.has(key) && key !== FAKE_USER_KEY) {
      return refused({ status: 401, body: { error: "Invalid API key" } });
    }
    const parent = child?.parent ?? key;
    return {
      answer: { status: 200, body: {} } as Answer,
      finish: () => {
        usedToday.set(parent, (usedToday.get(parent) ?? 0) + call.usd);
        if (child === undefined) return;
        child.underWayUsd -= call.usd;
        child.usedUsd += call.usd;
        child.calls += 1;
        const added = { ...NO_TOKENS, ...call.tokens };
        child.tokens = {
          input: child.tokens.input + added.input,
          cached_input: child.tokens.cached_input + added.cached_input,
          cache_write_5m: child.tokens.cache_write_5m + added.cache_write_5m,
          cache_write_1h: child.tokens.cache_write_1h + added.cache_write_1h,
          output: child.tokens.output + added.output,
        };
        if (call.unpricedModel !== undefined)
          child.unpriced = [...new Set([...child.unpriced, call.unpricedModel])];
        touch(child);
      },
    };
  });

  const httpClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const key = request.headers.authorization?.replace(/^Bearer /, "");
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : null;
      const { fault } = gateway;
      const isReached = fault === null || fault._tag === "LosesAnswers";
      const given = isReached ? answer(request.method, url, key, body, now) : undefined;
      gateway.requests.push({
        method: request.method,
        path: url.pathname,
        after: url.searchParams.get("after"),
        key,
        body,
        status: given?.status ?? null,
      });
      if (fault?._tag === "Hangs") return yield* Effect.never;
      if (fault?._tag === "Down" || fault?._tag === "LosesAnswers")
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        });
      return HttpClientResponse.fromWeb(
        request,
        fault
          ? new Response(fault.body, { status: fault.status })
          : new Response(encodeAnswer(given!.body), {
              status: given!.status,
              headers: { ...given!.headers },
            }),
      );
    }),
  );

  return Object.assign(gateway, {
    answer,
    startCall,
    call: Effect.fnUntraced(function* (key: string, call: FakeCall) {
      const { answer: answered, finish } = yield* startCall(key, call);
      finish();
      return answered;
    }),
    addStranger: (parent: string, label: string, usedUsd: number, now: number) => {
      const child: Child = {
        id: `stranger-${children.size}`,
        parent,
        keySha256: hashOf(label),
        label,
        capUsd: null,
        expiresAt: now + 86_400_000,
        ended: false,
        usedUsd,
        calls: 1,
        underWayUsd: 0,
        tokens: NO_TOKENS,
        unpriced: [],
        refused: 0,
        countingSince: now,
        changedAt: 0,
      };
      children.set(child.id, child);
      usedToday.set(parent, (usedToday.get(parent) ?? 0) + usedUsd);
      touch(child);
    },
    loseStore: () => {
      children.clear();
      store += 1;
      changes = 0;
    },
    dropTotals: (id: string, usedUsd: number) => {
      const child = children.get(id);
      if (child === undefined) return;
      child.usedUsd = usedUsd;
      touch(child);
    },
    children: () => [...children.values()],
    layer: Layer.succeed(HttpClient.HttpClient, httpClient),
  });
};
