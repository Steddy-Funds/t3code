import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

export const FAKE_GATEWAY_URL = "http://gateway.example.test";
export const FAKE_MANAGER_KEY = "fake-manager-key-0123456789";
export const FAKE_READER_KEY = "fake-reader-key-0123456789";

type JsonObject = Schema.JsonObject;

export interface FakeGatewayEvent {
  readonly id: string;
  readonly at: string;
  readonly kind: string;
  readonly provider?: string;
  readonly key?: string;
  readonly reason?: string;
  readonly detail?: JsonObject;
}

type Fault =
  | { readonly _tag: "Down" }
  | { readonly _tag: "Hangs" }
  | { readonly _tag: "Answers"; readonly status: number; readonly body: string };

const decodeRequestBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const encodeAnswer = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const MAX_MINUTES = 720;
const MAX_EXTRA_USD = 300;

const loginStatus = (login: string, index: string, usedPercent: number): JsonObject => ({
  login,
  index,
  used_percent: usedPercent,
  resets_at: "2030-01-08T09:00:00Z",
  held_percent: 17,
  cushion_percent: 2,
  enabled: true,
  free_resets: 1,
  free_reset_expires_at: "2030-01-03T04:00:00Z",
  usd_per_percent: 15,
  outside_use: 0,
});

const usage = (calls: number, usd: number): JsonObject => ({
  calls,
  usd,
  tokens: {
    uncached: 0,
    cache_read: 0,
    cache_write_5m: 0,
    cache_write_1h: 0,
    output: 0,
    unclassified: 0,
  },
});

const keyStatus = (key: string, mode: string, today: number, week: number): JsonObject => ({
  key,
  mode,
  mode_in_file: mode,
  mode_until: null,
  set_by_thread: null,
  reason: null,
  today: usage(10, today),
  week: usage(70, week),
  by_provider: { claude: { today_usd: today, week_usd: week } },
  guarantee: null,
  refused: { pace: 0, hold: 0, spare: 0, empty: 0 },
});

export const fakeClaudeBudget: JsonObject = {
  provider: "claude",
  enforcing: true,
  error_check: {
    good: 10,
    blocks: 10,
    needed: 9,
    margin: 1.5,
    margin_that_passes: 1.3,
    failing_since: null,
    outside_use: 0,
  },
  pace_usd_per_hour: 17.5,
  pot: { usd: 6.2, cap_usd: 210, opens_at: "2030-01-01T15:39:00Z", low_since: null },
  spare: {
    open: false,
    since: null,
    last_closed_at: null,
    closed_reason: null,
    usd_now: 0,
    usd_expected: 136,
    expected_until: "2030-01-02T00:00:00Z",
    opens_at_usd: 52.5,
    closes_at_usd: 35,
    earliest_open_at: "2030-01-01T17:39:00Z",
  },
  logins: [
    loginStatus("a…@example.com", "1", 22),
    { ...loginStatus("b…@example.com", "2", 40), enabled: false },
  ],
};

const fakeCodexBudget: JsonObject = {
  provider: "codex",
  enforcing: false,
  error_check: {
    good: 3,
    blocks: 3,
    needed: 9,
    margin: 1.5,
    margin_that_passes: null,
    failing_since: null,
    outside_use: 0,
  },
  pace_usd_per_hour: null,
  pot: null,
  spare: null,
  logins: [loginStatus("c…@example.com", "3", 10)],
};

export const fakeBudgets: JsonObject = {
  version: 1,
  enabled: true,
  now: "2030-01-01T15:00:00Z",
  levels_read_at: "2030-01-01T14:58:00Z",
  levels_stale: false,
  you: { key: "control", role: "manager" },
  enforce: "when-ready",
  usd_basis: "api_list",
  prices_at: "2030-01-01T00:00:00Z",
  unpriced_models: null,
  limits: { on: true, off_until: null, set_by_thread: null, reason: null },
  agent_bounds: {
    extra_usd_used: 0,
    extra_usd_max: MAX_EXTRA_USD,
    redemptions_used: 0,
    redemptions_max: 1,
    max_minutes: MAX_MINUTES,
    renews_at: "2030-01-02T05:00:00Z",
  },
  providers: [fakeClaudeBudget, fakeCodexBudget],
  keys: [
    {
      ...keyStatus("builders", "free", 12, 38),
      guarantee: { claude: { day_usd: 30, left_usd: 18, held_usd: 90, short_usd: 0 } },
    },
    {
      ...keyStatus("swarm", "limited", 171, 640),
      refused: { pace: 212, hold: 0, spare: 0, empty: 0 },
    },
    { ...keyStatus("long", "spare", 0, 136), refused: { pace: 0, hold: 0, spare: 9, empty: 0 } },
  ],
  changes: null,
  events: null,
  next: "0",
  problems: null,
};

const fakeForecast: JsonObject = {
  version: 1,
  now: "2030-01-01T15:00:00Z",
  hours: 9,
  providers: [
    {
      provider: "claude",
      spare_now_usd: 0,
      spare_expected_usd: 136,
      spare_opens_at: "2030-01-01T17:39:00Z",
      limited_expected_usd: 157,
      resets_expiring: [{ login: "a…@example.com", index: "1", at: "2030-01-03T04:00:00Z" }],
    },
    {
      provider: "codex",
      spare_now_usd: null,
      spare_expected_usd: null,
      spare_opens_at: null,
      limited_expected_usd: null,
      resets_expiring: null,
    },
  ],
};

const refusal = (
  status: number,
  code: string,
  message: string,
  past: { readonly bound: number; readonly asked: number } | null = null,
) => ({
  status,
  body: {
    version: 1,
    error: { code, message, bound: past?.bound ?? null, asked: past?.asked ?? null },
  },
});

const allowedModes: Readonly<Record<string, ReadonlyArray<string>>> = {
  swarm: ["limited", "spare", "nitro", "default"],
  long: ["spare", "off", "default"],
};

export const makeFakeBudgetGateway = () => {
  const gateway = {
    budgets: fakeBudgets,
    forecast: fakeForecast,
    events: [] as Array<FakeGatewayEvent>,
    fault: null as Fault | null,
    canSaveChanges: true,
    requests: [] as Array<{
      readonly method: string;
      readonly path: string;
      readonly query: Readonly<Record<string, string>>;
      readonly key: string | undefined;
      readonly body: JsonObject | null;
    }>,
  };
  const changes = new Map<string, { readonly asked: string; readonly change: JsonObject }>();
  let extraUsd = 0;

  const change = (role: string, asked: JsonObject) => {
    if (role !== "manager") {
      return refusal(403, "not_manager", "Only a control key may change the budgets.");
    }
    const id = String(asked.id);
    const earlier = changes.get(id);
    if (earlier) {
      return earlier.asked === JSON.stringify(asked)
        ? { status: 200, body: { version: 1, change: earlier.change } }
        : refusal(409, "id_reused", "Another change has this id.");
    }
    const modes = allowedModes[String(asked.key)];
    if (asked.op === "mode" && !modes) {
      return refusal(
        403,
        "not_changeable",
        "Only a key that the file lists as limited or spare, and without a guarantee, can be changed.",
      );
    }
    if (asked.op === "mode" && !modes?.includes(String(asked.mode))) {
      return refusal(
        422,
        "mode_not_allowed",
        `${asked.key} may be set to ${modes?.join(", ") ?? ""}.`,
      );
    }
    const clears = asked.mode === "default" || asked.state === "on";
    if (!clears && typeof asked.minutes !== "number") {
      return refusal(400, "bad_request", "minutes must be 1 or more.");
    }
    if (typeof asked.minutes === "number" && asked.minutes > MAX_MINUTES) {
      return refusal(422, "too_long", `A change may last ${MAX_MINUTES} minutes at most.`, {
        bound: MAX_MINUTES,
        asked: asked.minutes,
      });
    }
    const usd = asked.op === "extra" ? Number(asked.usd) : 0;
    if (extraUsd + usd > MAX_EXTRA_USD) {
      return refusal(
        422,
        "over_daily_usd",
        `$${MAX_EXTRA_USD - extraUsd} of today's $${MAX_EXTRA_USD} is left to grant.`,
        { bound: MAX_EXTRA_USD, asked: extraUsd + usd },
      );
    }
    if (!gateway.canSaveChanges) {
      return refusal(503, "not_ready", "The change could not be saved, so it was not made.");
    }
    extraUsd += usd;
    const made: JsonObject = {
      id,
      op: asked.op ?? null,
      ...(asked.key === undefined ? {} : { key: asked.key }),
      value: asked.mode ?? asked.state ?? asked.usd ?? null,
      until: clears ? null : "2030-01-01T18:00:00Z",
      reason: asked.reason ?? null,
      thread: asked.thread ?? null,
    };
    changes.set(id, { asked: JSON.stringify(asked), change: made });
    return { status: 200, body: { version: 1, change: made } };
  };

  const eventsAfter = (query: Readonly<Record<string, string>>) => {
    const after = Number(query.after ?? 0);
    const start = after > gateway.events.length ? 0 : after;
    const events = gateway.events.slice(start, start + Number(query.limit ?? 100));
    return {
      status: 200,
      body: { version: 1, events, next: String(start + events.length) },
    };
  };

  const answer = (
    method: string,
    path: string,
    query: Readonly<Record<string, string>>,
    key: string | undefined,
    body: JsonObject | null,
  ): { readonly status: number; readonly body: unknown } => {
    if (key !== FAKE_MANAGER_KEY && key !== FAKE_READER_KEY) {
      return { status: 401, body: { error: "Invalid API key" } };
    }
    const role = key === FAKE_MANAGER_KEY ? "manager" : "reader";
    if (method === "POST" && path === "/v1/budgets/changes") return change(role, body ?? {});
    if (path === "/v1/budgets/events") return eventsAfter(query);
    if (path === "/v1/budgets/forecast") return { status: 200, body: gateway.forecast };
    if (path === "/v1/budgets") {
      return {
        status: 200,
        body:
          role === "manager" || gateway.budgets.enabled !== true
            ? gateway.budgets
            : { ...gateway.budgets, you: { key: "swarm", role } },
      };
    }
    return { status: 404, body: "404 page not found" };
  };

  const httpClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const query = Object.fromEntries(url.searchParams);
      const key = request.headers.authorization?.replace(/^Bearer /, "");
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequestBody(new TextDecoder().decode(request.body.body))
          : null;
      gateway.requests.push({ method: request.method, path: url.pathname, query, key, body });
      const { fault } = gateway;
      if (fault?._tag === "Hangs") return yield* Effect.never;
      if (fault?._tag === "Down") {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        });
      }
      const given = answer(request.method, url.pathname, query, key, body);
      return HttpClientResponse.fromWeb(
        request,
        fault
          ? new Response(fault.body, { status: fault.status })
          : new Response(encodeAnswer(given.body), { status: given.status }),
      );
    }),
  );

  return Object.assign(gateway, {
    layer: Layer.succeed(HttpClient.HttpClient, httpClient),
  });
};
