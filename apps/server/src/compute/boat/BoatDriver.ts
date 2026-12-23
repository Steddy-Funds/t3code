// Boat, through its CLI, as the account that `env` names, or else as the CLI's own. `boat new` sends its request once, without an idempotency key, so
// a create carries our operation ID as a label: a lost answer is looked up by it, never sent again.
import {
  ComputeFailure,
  type ComputeProviderCheck,
  type ComputeSandboxTarget,
  type ComputeSize,
  NonNegativeInt,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../../processRunner.ts";
import { failure } from "../Core.ts";
import { BOATS_OWN_MEMORY } from "../Limits.ts";
import {
  isInstalled,
  type KeptStarts,
  type NoStarts,
  sandboxName,
  type SandboxProvider,
  type SandboxRow,
} from "../SandboxProvider.ts";

const LABEL = "t3Operation";
const GIB = 1024 ** 3;

// docs.boat.dev/pricing. An unlisted type has no known price and can't be created.
const TYPES = {
  small: { cpuMillicores: 2000, memoryBytes: 4 * GIB, hourlyMicros: 18_000 },
  default: { cpuMillicores: 4000, memoryBytes: 8 * GIB, hourlyMicros: 36_000 },
  large: { cpuMillicores: 8000, memoryBytes: 16 * GIB, hourlyMicros: 72_000 },
  xlarge: { cpuMillicores: 16_000, memoryBytes: 32 * GIB, hourlyMicros: 200_000 },
} as const;
const isType = (value: string): value is keyof typeof TYPES => Object.hasOwn(TYPES, value);

/** Boat makes its own sizes, whatever is asked for. */
export const boatSize = (product: string) => {
  if (!isType(product)) return null;
  const { cpuMillicores, memoryBytes } = TYPES[product];
  return { cpuMillicores, memoryBytes };
};

const SIZES: ReadonlyArray<ComputeSize> = Object.entries(TYPES).map(
  ([product, { hourlyMicros, ...size }]) => ({ product, size, hourlyMicros }),
);

const Sandbox = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/)),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.String,
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const Listing = Schema.Struct({
  sandboxes: Schema.Array(Sandbox),
  pageInfo: Schema.optionalKey(
    Schema.Struct({ nextCursor: Schema.NullOr(Schema.String), hasMore: Schema.Boolean }),
  ),
});
/**
 * What is only shown, or only keeps some starts back. Boat's wire can change, and a start must not
 * fail on that, so one that can't be read counts as missing.
 */
const shown = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(
    Schema.NullOr(schema).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
  );
const Window = Schema.Struct({ limit: shown(NonNegativeInt), remaining: shown(NonNegativeInt) });
/** Strict only where a start could cost more than its quote. */
const Limits = Schema.Struct({
  /** Null when nothing can start now, whatever `canStart` says. */
  nextStartDollars: Schema.NullOr(Schema.Number),
  startWindowFull: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ freesAt: shown(Schema.String) })),
  ),
  starts: shown(
    Schema.Struct({
      unlimited: shown(Schema.Boolean),
      day: shown(Window),
      hour: shown(Window),
      minute: shown(Window),
    }),
  ),
  /** Where a start past the plan is paid from: `wallet`, or the next invoice once it is on. */
  keepGoing: shown(Schema.Struct({ mode: shown(Schema.String), enabled: shown(Schema.Boolean) })),
  wallet: shown(Schema.Struct({ balanceDollars: shown(Schema.Finite) })),
  canStart: shown(Schema.Boolean),
  activeSandboxes: shown(Schema.Finite),
  maxActiveSandboxes: shown(Schema.Finite),
  machineTypes: shown(
    Schema.Array(Schema.Struct({ type: Schema.String, available: Schema.Boolean })),
  ),
  planIncluded: shown(
    Schema.Struct({ vmHoursRemaining: shown(Schema.Finite), periodEnd: shown(Schema.String) }),
  ),
  subscriptionCancelAtPeriodEnd: shown(Schema.Boolean),
  /** Counts a larger machine as more hours, as the plan does. */
  last24hUsageSeconds: shown(Schema.Finite),
});
const Status = Schema.Struct({
  account: Schema.Struct({
    signedIn: Schema.Boolean,
    identifier: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});
const Refusal = Schema.Struct({
  event: Schema.Literal("error"),
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
});

const readListing = Schema.decodeEffect(Schema.fromJsonString(Listing));
const readLimits = Schema.decodeEffect(Schema.fromJsonString(Limits));
const readStatus = Schema.decodeEffect(Schema.fromJsonString(Status));
const readRefusal = Schema.decodeEffect(Schema.fromJsonString(Refusal));

/** Boat did nothing then. After any other status, or none, it may have. */
const isRefusal = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 409;

const STATUS: Record<string, ComputeSandboxTarget["status"]> = {
  init: "starting",
  provisioning: "starting",
  provisioned: "starting",
  cloning: "starting",
  ready: "running",
  idle: "running",
  running: "running",
  stopping: "stopping",
  stopped: "stopped",
  cancelled: "stopped",
  error: "failed",
};

const rowOf = ({ id, name, state, type, createdAt, labels }: typeof Sandbox.Type): SandboxRow => ({
  resourceId: id,
  name: name ?? id,
  status: STATUS[state.toLowerCase()] ?? "unknown",
  createdAt: createdAt ?? null,
  product: type ?? "unknown",
  claim: labels?.[LABEL] ?? null,
});

const DAY_MS = 86_400_000;
const readTime = (text: string | null | undefined) =>
  Option.getOrNull(Option.map(DateTime.make(text ?? ""), DateTime.toEpochMillis));

/**
 * When the plan has starts again, if all it includes are used. Null: Boat doesn't say. Past those,
 * Boat may charge for the start itself: see `extraStartOf`.
 */
const startsAgainAtMs = ({ nextStartDollars, startWindowFull }: typeof Limits.Type) => {
  if (nextStartDollars === 0 && !startWindowFull) return undefined;
  return readTime(startWindowFull?.freesAt);
};

/** A small plan would otherwise have none for anything but a person's own. */
const keptOf = ({ starts }: typeof Limits.Type, keep: number) =>
  Math.min(keep, Math.floor((starts?.day?.limit ?? Infinity) / 2));

/** How many of the day's starts have to come back before one is free that isn't kept. */
const startsMissing = (plan: typeof Limits.Type, keep: number) => {
  const { unlimited, day } = plan.starts ?? {};
  if (unlimited || typeof day?.remaining !== "number") return 0;
  return Math.max(0, keptOf(plan, keep) - day.remaining + 1);
};

/**
 * Whether Boat surely takes that much from the wallet. With anything missing or another way to pay it
 * could end up on an invoice.
 */
const paysFromWallet = ({ canStart, keepGoing, wallet }: typeof Limits.Type, dollars: number) =>
  canStart !== false &&
  keepGoing?.mode === "wallet" &&
  keepGoing.enabled === false &&
  (wallet?.balanceDollars ?? -1) >= dollars;

/** How many to keep: none while a person's own start could be paid for after the plan's last. */
const keepOf = (
  plan: typeof Limits.Type,
  { keepStarts = 0, paidStartMicros = 0 }: KeptStarts,
): number => {
  const most = paidStartMicros / 1_000_000;
  const next = plan.nextStartDollars;
  const isPaid = most > 0 && next !== null && next <= most && paysFromWallet(plan, most);
  return isPaid ? 0 : keepStarts;
};

/** What a start past the plan costs if it comes from the wallet, and none otherwise. */
const extraStartOf = (
  plan: typeof Limits.Type,
  keep: number,
): Required<Pick<NoStarts, "extraStart">> | null => {
  const { nextStartDollars: dollars, starts } = plan;
  if (dollars === null || !(dollars > 0) || !paysFromWallet(plan, dollars)) return null;
  // While the day has starts left, Boat could take one of those that are kept.
  const left = starts?.day?.remaining;
  if (keep > 0 && !starts?.unlimited) {
    if (typeof left !== "number" || (left > 0 && startsMissing(plan, keep) > 0)) return null;
  }
  return { extraStart: { micros: Math.max(1, Math.round(dollars * 1_000_000)) } };
};

/** An included start that is back by then is waited for, once, and not paid for. */
const SOON_MS = 60_000;

/** How many creates may be under way at once. */
const LANES = 8;
/**
 * Whether one more start is only certain to be included while no other is under way, since what Boat
 * says may not count those yet.
 */
const isTight = (plan: typeof Limits.Type, keep: number) => {
  const { unlimited, day, hour, minute } = plan.starts ?? {};
  if (unlimited) return false;
  const left = [(day?.remaining ?? 0) - keptOf(plan, keep), hour?.remaining, minute?.remaining];
  return left.some((starts) => (starts ?? 0) < LANES);
};

/**
 * The latest that so many starts are back, each a day after it was used. Boat says so only once all
 * are used, and its listing lacks some, which can only make it sooner. Null: it lacks too many.
 */
const startsBackAtMs = (rows: ReadonlyArray<SandboxRow>, missing: number, now: number) => {
  const used = rows
    .map(({ createdAt }) => readTime(createdAt) ?? 0)
    .filter((at) => at > now - DAY_MS)
    .toSorted((a, b) => a - b);
  const last = used[missing - 1];
  return last === undefined ? null : last + DAY_MS;
};

/** What the plan has against one more start that leaves `keep` of the day's, null if nothing. */
const noStartsOf = (
  plan: typeof Limits.Type,
  rows: ReadonlyArray<SandboxRow>,
  keep: number,
  now: number,
): NoStarts | null => {
  const againAtMs = startsAgainAtMs(plan);
  const missing = keep ? startsMissing(plan, keep) : 0;
  const extra = againAtMs === undefined ? null : extraStartOf(plan, keep);
  // Boat refuses, and says neither why nor for how long.
  if (againAtMs === null) return { ...extra };
  if (missing === 0)
    return againAtMs === undefined ? null : { startsAgainAtMs: againAtMs, ...extra };
  const backAtMs = startsBackAtMs(rows, missing, now);
  return {
    startsKept: true,
    ...extra,
    ...(backAtMs !== null && { startsAgainAtMs: Math.max(backAtMs, againAtMs ?? 0) }),
  };
};

/** How long the plan's hours last at the pace of the last day. */
const hoursLast = (
  {
    planIncluded,
    last24hUsageSeconds: used,
    subscriptionCancelAtPeriodEnd: ends,
  }: typeof Limits.Type,
  now: number,
): Pick<ComputeProviderCheck, "hoursRunOutAtMs" | "hoursRenewAtMs"> => {
  const hours = planIncluded?.vmHoursRemaining;
  if (typeof hours !== "number" || hours <= 0) return {};
  const periodEndMs = readTime(planIncluded?.periodEnd);
  const renewAtMs = periodEndMs !== null && periodEndMs > now ? periodEndMs : null;
  const days = used ? (hours * 3600) / used : Infinity;
  const runOutAtMs = now + days * DAY_MS;
  if (runOutAtMs < (renewAtMs ?? now + 365 * DAY_MS))
    return { hoursRunOutAtMs: Math.floor(runOutAtMs) };
  return renewAtMs === null || ends ? {} : { hoursRenewAtMs: renewAtMs };
};

const noStarts = ({ extraStart: _, ...when }: NoStarts) =>
  new ComputeFailure({ code: "busy", reason: "rate", ...when });

const protocol = () => failure("unavailable", "protocol");

/**
 * On a long way, the few packets lost on some routes hold a connection to 0.5 MB/s with Linux's
 * default. A connection keeps what was set when it opened, so this runs before the worker's.
 */
const STEADY_LINE = "modprobe tcp_bbr && sysctl -w net.ipv4.tcp_congestion_control=bbr";

/** One account, whose key only ever reaches the CLI by its environment. */
export const boatAccount = (folder: string, key: string): NodeJS.ProcessEnv => ({
  XDG_CONFIG_HOME: folder,
  BOAT_API_KEY: key,
  // What the server's own environment says is about the machine's account.
  BOAT_ORG: undefined,
  BOAT_KEY_FILE: undefined,
  BOAT_PRIVATE_KEY: undefined,
});

export const makeBoat = Effect.fn("BoatDriver.make")(function* (
  command: string,
  env?: NodeJS.ProcessEnv,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const lanes = yield* Semaphore.make(LANES);
  const boat = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    timeout?: "2 minutes",
    late: ComputeFailure = failure("unavailable", "provider"),
  ) {
    const { code, stdout } = yield* runner
      .run({
        command,
        args: ["--no-update", "--json", ...args],
        env,
        timeout: timeout ?? "10 seconds",
      })
      .pipe(
        Effect.mapError(({ _tag }) =>
          _tag === "ProcessTimeoutError" ? late : failure("unavailable", "provider"),
        ),
      );
    if (code === 0) return stdout;
    const refusal = yield* readRefusal(stdout.trim()).pipe(Effect.option);
    const { status = 0 } = Option.getOrElse(refusal, () => ({ status: 0 }));
    if (status === 401) return yield* failure("unavailable", "signed_out");
    return yield* isRefusal(status) ? failure("unavailable", "provider") : late;
  });

  const list = Effect.gen(function* () {
    const text = yield* boat(["list", "--all"]);
    const listing = yield* readListing(text).pipe(Effect.mapError(protocol));
    if (listing.pageInfo?.hasMore) return yield* protocol();
    return listing.sandboxes.map(rowOf);
  });

  const limits = Effect.suspend(() => boat(["limits", "--all"])).pipe(
    Effect.flatMap((text) => readLimits(text).pipe(Effect.mapError(protocol))),
  );

  const check = Effect.gen(function* () {
    const [plan, { account }] = yield* Effect.all(
      [
        limits,
        boat(["status"]).pipe(
          Effect.flatMap((text) => readStatus(text).pipe(Effect.mapError(protocol))),
        ),
      ],
      { concurrency: 2 },
    );
    if (!account.signedIn) return yield* failure("unavailable", "signed_out");
    const { maxActiveSandboxes: most } = plan;
    const offered = new Map(plan.machineTypes?.map(({ type, available }) => [type, available]));
    const againAtMs = startsAgainAtMs(plan);
    const extra = againAtMs === undefined ? null : extraStartOf(plan, 0);
    const startsLeft = plan.starts?.unlimited ? null : plan.starts?.day?.remaining;
    const checked: ComputeProviderCheck = {
      ...(account.identifier && { account: account.identifier.slice(0, 256) }),
      canStart:
        plan.canStart === false || againAtMs !== undefined
          ? 0
          : typeof most === "number"
            ? Math.max(0, Math.floor(most - (plan.activeSandboxes ?? 0)))
            : null,
      ...(againAtMs !== undefined && { startsAgainAtMs: againAtMs }),
      ...(typeof startsLeft === "number" && { startsLeft }),
      ...(extra && { extraStartMicros: extra.extraStart.micros }),
      hoursLeft: plan.planIncluded?.vmHoursRemaining ?? null,
      ...hoursLast(plan, yield* Clock.currentTimeMillis),
      sizes: SIZES.map((size) =>
        offered.get(size.product) === false ? { ...size, unavailable: true } : size,
      ),
    };
    return checked;
  });

  // One string: the CLI hands it to the sandbox's shell, as `boat ssh ID "cd repo && npm test"`.
  const shell: SandboxProvider["shell"] = ({ resourceId }, script) => ({
    command,
    args: ["--no-update", "ssh", resourceId, `sudo -n sh -c '${script.replaceAll("'", `'\\''`)}'`],
    ...(env && { env }),
  });

  const first = yield* Semaphore.make(1);
  let hasKey = false;
  /**
   * The first `boat ssh` on a machine makes its SSH key and says so on stdout, where the worker's
   * frames belong. So the first one of this server comes here, where nobody reads that. `boat exec`
   * needs no key and takes a second less.
   */
  const steadyLine = Effect.fnUntraced(function* (row: SandboxRow) {
    const done = yield* Effect.gen(function* () {
      if (hasKey) return false;
      const { code } = yield* runner.run({ ...shell(row, STEADY_LINE), timeout: "20 seconds" });
      return (hasKey = code === 0);
    }).pipe(
      first.withPermits(1),
      Effect.orElseSucceed(() => false),
    );
    if (!done)
      yield* boat(["exec", row.resourceId, "--", "sudo", "-n", "sh", "-c", STEADY_LINE]).pipe(
        Effect.ignore,
      );
  });

  const provider: SandboxProvider = {
    label: "Boat",
    docker: true,
    local: false,
    ownMemoryBytes: BOATS_OWN_MEMORY,
    available: isInstalled(command).pipe(Effect.provideContext(services)),
    sizes: SIZES,
    check,
    room: (checked) => (checked ? (checked.canStart ?? Infinity) : 0),
    list,
    noStarts: Effect.fnUntraced(function* (kept) {
      const [rows, plan] = yield* Effect.all([list, limits], { concurrency: 2 });
      const none = noStartsOf(plan, rows, keepOf(plan, kept), yield* Clock.currentTimeMillis);
      const { maxActiveSandboxes: most, activeSandboxes } = plan;
      const full = typeof most === "number" && (activeSandboxes ?? 0) >= most;
      // Stopping one there frees a place.
      if ((!none || none.extraStart) && full) return yield* failure("unavailable", "quota");
      return none ?? (plan.canStart === false ? {} : null);
    }),
    quote: Effect.fn("BoatDriver.quote")(function* (input, expiresAtMs) {
      const { product, resources, ttlSeconds, maxCostMicros, policyRevision } = input;
      if (!isType(product)) return yield* failure("unsupported_surface", "provider");
      const { cpuMillicores, memoryBytes, hourlyMicros } = TYPES[product];
      if (resources.cpuMillicores > cpuMillicores || resources.memoryBytes > memoryBytes)
        return yield* failure("invalid_request", "quota");
      if (Math.ceil((hourlyMicros * ttlSeconds) / 3600) > maxCostMicros)
        return yield* failure("budget_exceeded", "rate");
      return {
        kind: "metered" as const,
        rateRevision: policyRevision,
        hourlyMicros,
        validUntilMs: expiresAtMs,
      };
    }),
    mark: (operationId) => operationId,
    create: Effect.fn("BoatDriver.create")(function* (input, ttlSeconds, claim, pay) {
      const { operationId, product } = input;
      const isOurs = (row: SandboxRow) => row.claim === operationId;
      const send = runner
        .run({
          command,
          args: [
            "--no-update",
            "--json",
            "new",
            "--type",
            product,
            "--ttl",
            String(ttlSeconds),
            "--no-env",
            "--visibility",
            "private",
            "--label",
            `${LABEL}=${operationId}`,
            "--name",
            sandboxName(operationId),
          ],
          env,
          timeout: "5 minutes",
        })
        .pipe(Effect.option);
      /** Without an answer nothing was sent: it has to be alone to know what its start costs. */
      const start = Effect.fnUntraced(function* (alone: boolean) {
        const [before, plan] = yield* Effect.all([list, limits], { concurrency: 2 });
        if (before.some(isOurs)) return yield* failure("request_conflict", "idempotency");
        const now = yield* Clock.currentTimeMillis;
        const keep = keepOf(plan, input);
        const none = noStartsOf(plan, before, keep, now);
        if (none) {
          if (!none.extraStart || !pay) return yield* noStarts(none);
          // Before it waits for others, so that a refusal never does.
          yield* pay(none, alone);
          const waitMs = (none.startsAgainAtMs ?? Infinity) - now;
          if (!alone) return waitMs > SOON_MS ? {} : { waitMs: Math.max(0, waitMs) + 1000 };
        } else if (!alone && isTight(plan, keep)) return {};
        yield* claim(operationId);
        return { answer: yield* send };
      });
      const beside = start(false).pipe(lanes.withPermits(1));
      let sent = yield* beside;
      if (sent.waitMs) {
        yield* Effect.sleep(sent.waitMs);
        sent = yield* beside;
      }
      if (!sent.answer) sent = yield* start(true).pipe(lanes.withPermits(LANES));
      const answer = sent.answer ?? Option.none();
      const refusal = Option.isSome(answer)
        ? yield* readRefusal(answer.value.stdout.trim()).pipe(Effect.option)
        : Option.none();
      if (Option.isSome(refusal)) {
        const { status = 0, code } = refusal.value;
        if (status === 401) return yield* failure("unavailable", "signed_out");
        if (status === 429 || code === "rate_limited") return yield* noStarts({});
        if (isRefusal(status)) return yield* failure("unavailable", "quota");
      }
      // Nobody else knows the label, no sandbox had it before, and a fork doesn't inherit it. So the
      // only one that has it is the one asked for, whatever became of the answer.
      const lost = failure("outcome_unknown", "provider");
      const rows = yield* list.pipe(
        Effect.map((all) => all.filter(isOurs)),
        Effect.filterOrFail(
          (found) => found.length > 0,
          () => lost,
        ),
        Effect.retry({ times: 5, schedule: Schedule.spaced("1 second") }),
        Effect.mapError(() => lost),
      );
      const [row] = rows;
      if (!row || rows.length > 1 || row.product !== product) return yield* lost;
      yield* steadyLine(row);
      return row;
    }),
    stop: ({ resourceId }) => boat(["stop", resourceId], "2 minutes").pipe(Effect.asVoid),
    extend: ({ resourceId }, ttlSeconds) =>
      boat(
        ["extend", resourceId, "--ttl", String(ttlSeconds)],
        undefined,
        failure("outcome_unknown", "provider"),
      ).pipe(Effect.asVoid),
    put: (resourceId, from, to) =>
      boat(
        ["files", "put", resourceId, from, to],
        "2 minutes",
        failure("outcome_unknown", "provider"),
      ).pipe(Effect.asVoid),
    shell,
  };
  return provider;
});
