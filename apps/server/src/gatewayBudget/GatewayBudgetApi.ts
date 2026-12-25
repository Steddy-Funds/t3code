import { ForwardCompatibleOptional } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const orNull = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)));

const listOf = <A, I>(item: Schema.Codec<A, I>) =>
  Schema.NullOr(Schema.Array(item)).pipe(
    Schema.decodeTo(
      Schema.Array(Schema.toType(item)),
      SchemaTransformation.transform({
        decode: (items: ReadonlyArray<A> | null) => items ?? [],
        encode: (items: ReadonlyArray<A>): ReadonlyArray<A> | null => items,
      }),
    ),
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  );

const Time = Schema.DateTimeUtcFromString;
const Version = Schema.Literal(1);

const Problem = Schema.Struct({ code: Schema.String, message: Schema.String, since: orNull(Time) });

const Limits = Schema.Struct({
  on: Schema.Boolean,
  off_until: orNull(Time),
  set_by_thread: orNull(Schema.String),
  reason: orNull(Schema.String),
});

const AgentBounds = Schema.Struct({
  extra_usd_used: Schema.Number,
  extra_usd_max: Schema.Number,
  redemptions_used: Schema.Number,
  redemptions_max: Schema.Number,
  max_minutes: Schema.Number,
  renews_at: orNull(Time),
});

const ErrorCheck = Schema.Struct({
  good: Schema.Number,
  blocks: Schema.Number,
  needed: Schema.Number,
  margin_that_passes: orNull(Schema.Number),
  failing_since: orNull(Time),
  outside_use: orNull(Schema.Number),
});

const Pot = Schema.Struct({
  usd: Schema.Number,
  cap_usd: Schema.Number,
  opens_at: orNull(Time),
  low_since: orNull(Time),
});

const Spare = Schema.Struct({
  open: Schema.Boolean,
  since: orNull(Time),
  last_closed_at: orNull(Time),
  closed_reason: orNull(Schema.String),
  usd_now: orNull(Schema.Number),
  usd_expected: orNull(Schema.Number),
  expected_until: orNull(Time),
  opens_at_usd: orNull(Schema.Number),
  closes_at_usd: orNull(Schema.Number),
  earliest_open_at: orNull(Time),
});

const Login = Schema.Struct({
  login: Schema.String,
  index: Schema.String,
  used_percent: orNull(Schema.Number),
  resets_at: orNull(Time),
  held_percent: orNull(Schema.Number),
  cushion_percent: orNull(Schema.Number),
  enabled: Schema.Boolean,
  free_resets: orNull(Schema.Number),
  free_reset_expires_at: orNull(Time),
  redeem_blocked: orNull(Schema.String),
  usd_per_percent: orNull(Schema.Number),
  outside_use: orNull(Schema.Number),
  sign_in_needed_since: ForwardCompatibleOptional(Schema.NullOr(Time)),
  provider_hold: ForwardCompatibleOptional(
    Schema.NullOr(Schema.Struct({ reason: orNull(Schema.String), since: Time })),
  ),
});

const Week = Schema.Struct({
  left_percent: orNull(Schema.Number),
  logins: Schema.Number,
  read: Schema.Number,
  next_reset_at: orNull(Time),
  used_up_until: orNull(Time),
});

const Provider = Schema.Struct({
  provider: Schema.String,
  enforcing: orNull(Schema.Boolean),
  error_check: orNull(ErrorCheck),
  pace_usd_per_hour: orNull(Schema.Number),
  pot: orNull(Pot),
  spare: orNull(Spare),
  logins: listOf(Login),
  week: ForwardCompatibleOptional(Schema.NullOr(Week)),
});
export type GatewayBudgetProvider = typeof Provider.Type;

const Usage = Schema.Struct({ calls: Schema.Number, usd: Schema.Number });

const LastRefused = Schema.Struct({
  provider: orNull(Schema.String),
  model: Schema.String,
  reason: orNull(Schema.String),
  at: Time,
  retry_at: orNull(Time),
});

const Key = Schema.Struct({
  key: Schema.String,
  mode: Schema.String,
  mode_in_file: Schema.String,
  mode_until: orNull(Time),
  set_by_thread: orNull(Schema.String),
  reason: orNull(Schema.String),
  today: Usage,
  week: Usage,
  by_provider: orNull(
    Schema.Record(
      Schema.String,
      Schema.Struct({ today_usd: Schema.Number, week_usd: Schema.Number }),
    ),
  ),
  guarantee: orNull(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        day_usd: Schema.Number,
        left_usd: Schema.Number,
        held_usd: Schema.Number,
        short_usd: Schema.Number,
      }),
    ),
  ),
  refused: orNull(
    Schema.Struct({
      pace: Schema.Number,
      hold: Schema.Number,
      spare: Schema.Number,
      empty: Schema.Number,
    }),
  ),
  last_refused: listOf(LastRefused),
});
export type GatewayBudgetKey = typeof Key.Type;

const Change = Schema.Struct({
  id: Schema.String,
  op: Schema.String,
  key: orNull(Schema.String),
  value: orNull(Schema.Json),
  until: orNull(Time),
  reason: orNull(Schema.String),
  thread: orNull(Schema.String),
});
export type GatewayBudgetChange = typeof Change.Type;

const Event = Schema.Struct({
  id: Schema.String,
  at: Time,
  kind: Schema.String,
  provider: orNull(Schema.String),
  key: orNull(Schema.String),
  reason: orNull(Schema.String),
  detail: orNull(Schema.Record(Schema.String, Schema.Json)),
});
export type GatewayBudgetEvent = typeof Event.Type;

const BudgetsOn = Schema.Struct({
  version: Version,
  enabled: Schema.Literal(true),
  now: Time,
  levels_read_at: orNull(Time),
  levels_stale: orNull(Schema.Boolean),
  you: Schema.Struct({ key: Schema.String, role: Schema.String }),
  enforce: orNull(Schema.String),
  prices_at: orNull(Time),
  unpriced_models: listOf(Schema.String),
  limits: orNull(Limits),
  agent_bounds: orNull(AgentBounds),
  providers: listOf(Provider),
  keys: listOf(Key),
  changes: listOf(Change),
  events: listOf(Event),
  next: orNull(Schema.String),
  problems: listOf(Problem),
  dashboard_url: ForwardCompatibleOptional(Schema.NullOr(Schema.String)),
});
export type GatewayBudgetsOn = typeof BudgetsOn.Type;

const BudgetsOff = Schema.Struct({
  version: Version,
  enabled: Schema.Literal(false),
  problems: listOf(Problem),
});

export const GatewayBudgetStatus = Schema.Union([BudgetsOn, BudgetsOff]);
export type GatewayBudgetStatus = typeof GatewayBudgetStatus.Type;

const ForecastOn = Schema.Struct({
  version: Version,
  enabled: Schema.Literal(true).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true as const))),
  now: Time,
  hours: Schema.Number,
  providers: listOf(
    Schema.Struct({
      provider: Schema.String,
      spare_now_usd: orNull(Schema.Number),
      spare_expected_usd: orNull(Schema.Number),
      spare_opens_at: orNull(Time),
      limited_expected_usd: orNull(Schema.Number),
      resets_expiring: listOf(
        Schema.Struct({ login: Schema.String, index: Schema.String, at: Time }),
      ),
    }),
  ),
});

export const GatewayBudgetForecast = Schema.Union([ForecastOn, BudgetsOff]);
export type GatewayBudgetForecast = typeof GatewayBudgetForecast.Type;

export type GatewayBudgetChangeRequest = {
  readonly id: string;
  readonly reason: string;
  readonly thread: string;
  readonly minutes?: number;
} & (
  | { readonly op: "mode"; readonly key: string; readonly mode: string }
  | { readonly op: "limits"; readonly state: "on" | "off" }
  | { readonly op: "extra"; readonly usd: number }
);

export const GatewayBudgetChangeAnswer = Schema.Struct({ version: Version, change: Change });

export const GatewayBudgetErrorAnswer = Schema.Struct({
  version: Version,
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    bound: orNull(Schema.Number),
    asked: orNull(Schema.Number),
  }),
});

export const GatewayBudgetVersion = Schema.Struct({ version: Schema.Number });
