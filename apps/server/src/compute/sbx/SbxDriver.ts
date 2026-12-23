// Docker Sandboxes on this host, through the documented `sbx` CLI (0.48 or later).
import * as NodeOS from "node:os";

import type { ComputeSandboxTarget } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";
import { failure } from "../Core.ts";
import { DOCKERS_OWN_MEMORY, SHARED_SIZES } from "../Limits.ts";
import {
  isInstalled,
  runCli,
  sandboxName,
  type SandboxProvider,
  type SandboxRow,
} from "../SandboxProvider.ts";

const MIB = 1024 * 1024;
const PRODUCT = "shell";
/** The machine is the user's own, and a sandbox gets the size that is asked for. */
const SIZES = [{ product: PRODUCT, hourlyMicros: 0 }];

/** What a person runs once, so that nothing in a sandbox opens pages in their browser. */
const CLOSE = ["settings", "set", "browser.enabled", "false"];
export const CLOSE_BROWSER = `sbx ${CLOSE.join(" ")}`;

const Daemon = Schema.fromJsonString(Schema.Struct({ socket: Schema.NonEmptyString }));
const Listing = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      name: Schema.String,
      status: Schema.String,
      created_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);

const HostBrowser = Schema.fromJsonString(Schema.Struct({ value: Schema.Boolean }));

const readDaemon = Schema.decodeEffect(Daemon);
const readListing = Schema.decodeEffect(Listing);
const readHostBrowser = Schema.decodeEffect(HostBrowser);

const STATUS: Record<string, ComputeSandboxTarget["status"]> = {
  creating: "starting",
  starting: "starting",
  running: "running",
  stopping: "stopping",
  deleting: "stopping",
  stopped: "stopped",
  failed: "failed",
};

export const makeSbx = Effect.fn("SbxDriver.make")(function* (command: string) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const sbx = (args: ReadonlyArray<string>, timeout?: "2 minutes" | "15 minutes") =>
    runCli(runner, command, ["--no-input", ...args], timeout);
  const decode = <A>(
    decoder: (text: string) => Effect.Effect<A, Schema.SchemaError>,
    text: string,
  ) => decoder(text).pipe(Effect.mapError(() => failure("unavailable", "protocol")));

  const list = Effect.gen(function* () {
    // Any other command may start the daemon. No daemon means no running sandbox.
    yield* decode(readDaemon, yield* sbx(["daemon", "status", "--json"]));
    const rows = yield* decode(readListing, yield* sbx(["ls", "--json"]));
    return rows.map((row): SandboxRow => ({
      resourceId: row.id,
      name: row.name,
      status: STATUS[row.status.toLowerCase()] ?? "unknown",
      createdAt: row.created_at ?? null,
      product: PRODUCT,
      claim: row.name,
    }));
  });

  // Any process inside could open pages in the user's own browser. Only this host setting stops it.
  const opensBrowser = Effect.gen(function* () {
    const browser = yield* sbx(["settings", "get", "browser.enabled", "--json"]);
    return (yield* decode(readHostBrowser, browser)).value;
  });
  const closedBrowser = Effect.gen(function* () {
    if (yield* opensBrowser) return yield* failure("denied", "provider");
  });

  const provider: SandboxProvider = {
    label: "Docker Sandboxes",
    docker: true,
    local: true,
    ownMemoryBytes: DOCKERS_OWN_MEMORY,
    available: isInstalled(command).pipe(Effect.provideContext(services)),
    closeBrowser: Effect.gen(function* () {
      if (yield* opensBrowser) yield* sbx(CLOSE);
    }),
    sizes: SIZES,
    check: list.pipe(
      Effect.andThen(closedBrowser),
      Effect.as({ canStart: null, hoursLeft: null, sizes: SIZES }),
    ),
    room: () => {
      const cores = NodeOS.availableParallelism() - (NodeOS.loadavg()[0] ?? 0);
      return Math.max(
        0,
        Math.floor(
          Math.min(
            (cores * 1000) / SHARED_SIZES[1].cpuMillicores,
            NodeOS.freemem() / SHARED_SIZES[1].memoryBytes,
          ),
        ),
      );
    },
    list,
    quote: Effect.fn("SbxDriver.quote")(function* (input, expiresAtMs) {
      const { product, resources, policyRevision, ttlSeconds } = input;
      if (product !== PRODUCT) return yield* failure("unsupported_surface", "provider");
      if (resources.cpuMillicores < 1000 || resources.memoryBytes < 512 * MIB)
        return yield* failure("invalid_request", "quota");
      return {
        kind: "included" as const,
        policyRevision,
        validUntilMs: expiresAtMs,
        maxTtlSeconds: ttlSeconds,
        quota: resources,
      };
    }),
    mark: sandboxName,
    create: Effect.fn("SbxDriver.create")(function* ({ operationId, resources }, _ttl, claim) {
      yield* closedBrowser;
      const name = sandboxName(operationId);
      if ((yield* list).some((row) => row.name === name))
        return yield* failure("request_conflict", "idempotency");
      yield* claim(name);
      // One runs on this host, whose size the server that asks may not know.
      const cores = NodeOS.availableParallelism();
      // Without a path, sbx mounts no host folder. Its default MCP mode lets a process inside attach
      // any server registered on the host.
      const created = yield* sbx(
        [
          "create",
          "--no-progress",
          "--name",
          name,
          "--cpus",
          String(Math.min(Math.floor(resources.cpuMillicores / 1000), cores)),
          "--memory",
          `${Math.floor(Math.min(resources.memoryBytes, NodeOS.totalmem() / 2) / MIB)}m`,
          "--skills",
          "off",
          "--static-mcp",
          "none",
          PRODUCT,
        ],
        "15 minutes",
      ).pipe(
        Effect.andThen(list),
        Effect.mapError(() => failure("outcome_unknown", "provider")),
      );
      const rows = created.filter((row) => row.name === name);
      const [row] = rows;
      if (!row || rows.length > 1) return yield* failure("outcome_unknown", "provider");
      return row;
    }),
    // `stop` and `exec` know a sandbox only by name.
    stop: ({ name }) => sbx(["stop", name, "--json"], "2 minutes").pipe(Effect.asVoid),
    shell: ({ name }, script) => ({
      command,
      args: ["--no-input", "exec", "-i", "-u", "root", "--no-progress", name, "sh", "-c", script],
    }),
  };
  return provider;
});
