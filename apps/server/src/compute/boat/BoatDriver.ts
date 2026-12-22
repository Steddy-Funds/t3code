// Boat, through its CLI, as the account that `env` names, or else as the CLI's own. `boat new` sends its request once, without an idempotency key, so
// a create carries our operation ID as a label: a lost answer is looked up by it, never sent again.
import {
  ComputeFailure,
  type ComputeProviderCheck,
  type ComputeSandboxTarget,
  type ComputeSize,
  NonNegativeInt,
} from "@t3tools/contracts";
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
import {
  isInstalled,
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
const Limits = Schema.Struct({
  /** Null when nothing can start now, whatever `canStart` says. */
  nextStartDollars: Schema.NullOr(Schema.Number),
  startWindowFull: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ freesAt: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  ),
  starts: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        unlimited: Schema.optionalKey(Schema.Boolean),
        day: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({ remaining: Schema.optionalKey(Schema.NullOr(NonNegativeInt)) }),
          ),
        ),
      }),
    ),
  ),
  canStart: Schema.optionalKey(Schema.Boolean),
  activeSandboxes: Schema.optionalKey(Schema.Number),
  maxActiveSandboxes: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  machineTypes: Schema.optionalKey(
    Schema.Array(Schema.Struct({ type: Schema.String, available: Schema.Boolean })),
  ),
  planIncluded: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ vmHoursRemaining: Schema.optionalKey(Schema.NullOr(Schema.Finite)) }),
    ),
  ),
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

/**
 * When the plan has starts again, if all it includes are used. Null: Boat doesn't say. Past those,
 * Boat may charge for the start itself, which no quote covers.
 */
const startsAgainAtMs = ({ nextStartDollars, startWindowFull }: typeof Limits.Type) => {
  if (nextStartDollars === 0 && !startWindowFull) return undefined;
  const at = Option.map(DateTime.make(startWindowFull?.freesAt ?? ""), DateTime.toEpochMillis);
  return Option.getOrNull(at);
};

const noStarts = (againAtMs: number | null) =>
  new ComputeFailure({
    code: "busy",
    reason: "rate",
    ...(againAtMs !== null && { startsAgainAtMs: againAtMs }),
  });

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
  const boat = Effect.fnUntraced(function* (args: ReadonlyArray<string>, timeout?: "2 minutes") {
    const { code, stdout } = yield* runner
      .run({
        command,
        args: ["--no-update", "--json", ...args],
        env,
        timeout: timeout ?? "10 seconds",
      })
      .pipe(Effect.mapError(() => failure("unavailable", "provider")));
    if (code === 0) return stdout;
    const refusal = yield* readRefusal(stdout.trim()).pipe(Effect.option);
    const signedOut = Option.isSome(refusal) && refusal.value.status === 401;
    return yield* failure("unavailable", signedOut ? "signed_out" : "provider");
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
    const { maxActiveSandboxes: most, activeSandboxes = 0 } = plan;
    const offered = new Map(plan.machineTypes?.map(({ type, available }) => [type, available]));
    const againAtMs = startsAgainAtMs(plan);
    const startsLeft = plan.starts?.unlimited ? null : plan.starts?.day?.remaining;
    const checked: ComputeProviderCheck = {
      ...(account.identifier && { account: account.identifier.slice(0, 256) }),
      canStart:
        plan.canStart === false || againAtMs !== undefined
          ? 0
          : typeof most === "number"
            ? Math.max(0, Math.floor(most - activeSandboxes))
            : null,
      ...(againAtMs !== undefined && { startsAgainAtMs: againAtMs }),
      ...(typeof startsLeft === "number" && { startsLeft }),
      hoursLeft: plan.planIncluded?.vmHoursRemaining ?? null,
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
    available: isInstalled(command).pipe(Effect.provideContext(services)),
    sizes: SIZES,
    check,
    room: (checked) => (checked ? (checked.canStart ?? Infinity) : 0),
    list,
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
    create: Effect.fn("BoatDriver.create")(function* ({ operationId, product }, ttlSeconds, claim) {
      const claimed = list.pipe(
        Effect.map((rows) => rows.filter((row) => row.claim === operationId)),
      );
      const [earlier, plan] = yield* Effect.all([claimed, limits], { concurrency: 2 });
      if (earlier.length) return yield* failure("request_conflict", "idempotency");
      const againAtMs = startsAgainAtMs(plan);
      if (againAtMs !== undefined) return yield* noStarts(againAtMs);
      yield* claim(operationId);
      const answer = yield* runner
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
      const refusal = Option.isSome(answer)
        ? yield* readRefusal(answer.value.stdout.trim()).pipe(Effect.option)
        : Option.none();
      if (Option.isSome(refusal)) {
        const { status = 0, code } = refusal.value;
        if (status === 401) return yield* failure("unavailable", "signed_out");
        if (status === 429 || code === "rate_limited") return yield* noStarts(null);
        if (status >= 400 && status < 500 && status !== 408 && status !== 409)
          return yield* failure("unavailable", "quota");
      }
      // Nobody else knows the label, no sandbox had it before, and a fork doesn't inherit it. So the
      // only one that has it is the one asked for, whatever became of the answer.
      const lost = failure("outcome_unknown", "provider");
      const rows = yield* claimed.pipe(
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
    put: (resourceId, from, to) =>
      boat(["files", "put", resourceId, from, to], "2 minutes").pipe(Effect.asVoid),
    shell,
  };
  return provider;
});
