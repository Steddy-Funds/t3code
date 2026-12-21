// Boat, through its documented HTTP API when this host has a key, else through a signed-in CLI.
// The CLI alone can only list: it has no idempotency key, so a create could be charged twice.
import { ComputeFailure, type ComputeSandboxTarget } from "@t3tools/contracts";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ProcessRunner from "../../processRunner.ts";
import { failure } from "../Core.ts";
import { runCli, type SandboxProvider, type SandboxRow } from "../SandboxProvider.ts";

const API = "https://boat.dev/api/v1";
const MAX_PAGES = 50;
const GIB = 1024 ** 3;

// docs.boat.dev/pricing. An unlisted type has no known price and can't be created.
const TYPES = {
  small: { cpuMillicores: 2000, memoryBytes: 4 * GIB, hourlyMicros: 18_000 },
  default: { cpuMillicores: 4000, memoryBytes: 8 * GIB, hourlyMicros: 36_000 },
  large: { cpuMillicores: 8000, memoryBytes: 16 * GIB, hourlyMicros: 72_000 },
  xlarge: { cpuMillicores: 16_000, memoryBytes: 32 * GIB, hourlyMicros: 200_000 },
} as const;
const isType = (value: string): value is keyof typeof TYPES => Object.hasOwn(TYPES, value);

const Sandbox = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/)),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.String,
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Listing = Schema.Struct({
  sandboxes: Schema.Array(Sandbox),
  pageInfo: Schema.optionalKey(
    Schema.Struct({ nextCursor: Schema.NullOr(Schema.String), hasMore: Schema.Boolean }),
  ),
});
const Created = Schema.Struct({ type: Schema.Literal("sandbox.created"), sandbox: Sandbox });
const ApiError = Schema.Struct({ code: Schema.String });

const readListing = Schema.decodeUnknownEffect(Listing);
const readCliListing = Schema.decodeEffect(Schema.fromJsonString(Listing));
const readCreated = Schema.decodeUnknownEffect(Created);
const readError = Schema.decodeUnknownEffect(ApiError);

const STATUS: Record<string, ComputeSandboxTarget["status"]> = {
  init: "starting",
  provisioning: "starting",
  provisioned: "starting",
  cloning: "starting",
  ready: "running",
  idle: "running",
  running: "running",
  archiving: "stopping",
  archived: "stopped",
  stopped: "stopped",
  cancelled: "stopped",
  error: "failed",
};

const rowOf = ({ id, name, state, type, createdAt }: typeof Sandbox.Type): SandboxRow => ({
  resourceId: id,
  name: name ?? id,
  status: STATUS[state.toLowerCase()] ?? "unknown",
  createdAt: createdAt ?? null,
  product: type ?? "unknown",
});

const protocol = () => failure("unavailable", "protocol");

export const makeBoat = Effect.fn("BoatDriver.make")(function* (command: string) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const key = Option.getOrUndefined(
    yield* Config.option(Config.Redacted("BOAT_API_KEY")).pipe(
      Effect.orElseSucceed(() => Option.none()),
    ),
  );
  const installed = isCommandAvailable(command).pipe(Effect.provideContext(services));

  /** `lost` is the failure when a request may have reached Boat but its answer didn't arrive. */
  const call = Effect.fn("BoatDriver.call")(function* (
    request: HttpClientRequest.HttpClientRequest,
    lost: ComputeFailure,
  ) {
    if (!key) return yield* failure("unsupported_surface", "provider");
    return yield* Effect.gen(function* () {
      const response = yield* http.execute(HttpClientRequest.bearerToken(request, key));
      const body = yield* response.json.pipe(Effect.option);
      const { status } = response;
      if (status >= 200 && status < 300) return Option.getOrElse(body, () => null);
      const { code } = yield* readError(Option.getOrElse(body, () => null)).pipe(
        Effect.orElseSucceed(() => ({ code: "" })),
      );
      if (status === 409 && code === "idempotency_key_reused")
        return yield* failure("request_conflict", "idempotency");
      if (status === 429) return yield* failure("busy", "rate");
      if (status >= 500 || status === 408 || status === 409) return yield* lost;
      return yield* failure("unavailable", "provider");
    }).pipe(
      Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(lost) }),
      Effect.mapError((error) => (error._tag === "ComputeFailure" ? error : lost)),
    );
  });

  const listHttp = Effect.gen(function* () {
    const rows: SandboxRow[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body: unknown = yield* call(
        HttpClientRequest.get(`${API}/sandboxes`).pipe(
          HttpClientRequest.setUrlParams({ limit: "200", ...(cursor ? { cursor } : {}) }),
        ),
        failure("unavailable", "provider"),
      );
      const listing: typeof Listing.Type = yield* readListing(body).pipe(Effect.mapError(protocol));
      rows.push(...listing.sandboxes.map(rowOf));
      if (!listing.pageInfo) return yield* protocol();
      cursor = listing.pageInfo.nextCursor;
      if (!listing.pageInfo.hasMore) return rows;
      if (!cursor || seen.has(cursor)) return yield* protocol();
      seen.add(cursor);
    }
    return yield* protocol();
  });

  const listCli = Effect.gen(function* () {
    const text = yield* runCli(runner, command, ["--no-update", "--json", "list", "--all"]);
    const listing = yield* readCliListing(text).pipe(Effect.mapError(protocol));
    if (listing.pageInfo?.hasMore) return yield* protocol();
    return listing.sandboxes.map(rowOf);
  });

  const provider: SandboxProvider = {
    label: "Boat",
    supports: installed.pipe(
      Effect.map((cli) => ({ inventory: cli || key !== undefined, create: cli && !!key })),
    ),
    list: key ? listHttp : listCli,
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
    create: Effect.fn("BoatDriver.create")(function* ({ operationId, product }, ttlSeconds) {
      const lost = failure("outcome_unknown", "provider");
      const request = yield* HttpClientRequest.post(`${API}/sandboxes`).pipe(
        HttpClientRequest.setHeader("Idempotency-Key", operationId),
        HttpClientRequest.bodyJson({
          type: product,
          ttlSeconds,
          noEnv: true,
          visibility: "private",
          labels: { t3Operation: operationId },
        }),
        Effect.mapError(() => failure("invalid_request", "provider")),
      );
      const body = yield* call(request, lost);
      const created = yield* readCreated(body).pipe(Effect.mapError(() => lost));
      const row = rowOf(created.sandbox);
      return row.product === product ? row : yield* lost;
    }),
    stop: ({ resourceId }) =>
      call(
        HttpClientRequest.post(`${API}/sandboxes/${resourceId}/stop`),
        failure("outcome_unknown", "provider"),
      ).pipe(Effect.asVoid),
    // One string: the CLI hands it to the sandbox's shell, as `boat ssh ID "cd repo && npm test"`.
    shell: ({ resourceId }, script) => ({
      command,
      args: [
        "--no-update",
        "ssh",
        resourceId,
        `sudo -n sh -c '${script.replaceAll("'", `'\\''`)}'`,
      ],
    }),
  };
  return provider;
});
