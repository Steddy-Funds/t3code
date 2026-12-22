// The sandbox providers installed on this host, for the local controller and for a linked main.
// Each running sandbox this server created is held by one session, which attaches a new worker after
// a restart or a dropped connection. Nothing here starts or wakes a sandbox that stopped.
import {
  ComputeAdapterId,
  ComputeProviderInstanceId,
  ComputeReuseCost,
  ComputeTargetId,
  type ComputeAdapter,
  type ComputeFailure,
  type ComputeProvider,
  type ComputeSandboxTarget,
  ComputeTailnet,
  type ComputeWorkerRequest,
  ComputeWorkspaceId,
  type EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
} from "@t3tools/contracts";
import { Architecture } from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { makeBoat } from "./boat/BoatDriver.ts";
import type { ComputeRoute, ComputeTransport, ComputeWorkerChannel } from "./ComputePorts.ts";
import { failure, fingerprint, newAdapterId, operationId, sameTarget } from "./Core.ts";
import type { SandboxProvider, SandboxRow } from "./SandboxProvider.ts";
import { makeSbx } from "./sbx/SbxDriver.ts";
import { BOOT_GUARD, go, NODE, NODE_BUILDS, start } from "./worker/Bootstrap.ts";
import { makeUpload } from "./Upload.ts";
import { workerBundle, type WorkerBundle } from "./worker/Bundle.ts";
import { connectWorker, frameStream } from "./worker/Host.ts";
import { makeNodeCopy, type NodeCopy } from "./worker/NodeCopy.ts";
import * as Tailnet from "./worker/Tailnet.ts";

const KEEP_ENDED_MS = 7 * 24 * 60 * 60 * 1000;
const CONNECTING_MS = 60_000;
const MAX_RETRY_MS = 30_000;
const SILENT_MS = 15_000;
const ENDED = new Set(["stopping", "stopped", "failed", "deleted"]);

/** A sandbox this server created. The provider's own name for it is never proof of that. */
const Managed = Schema.Struct({
  adapterId: ComputeAdapterId,
  targetId: ComputeTargetId,
  generation: PositiveInt,
  resourceId: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
  product: Schema.String,
  expiresAtMs: NonNegativeInt,
  cost: ComputeReuseCost,
  /** The boot T3 first reached it in. Another one means that it stopped in between. */
  bootId: Schema.optionalKey(Schema.String),
  /** Written before it joins, so that a stop always takes it off first. */
  tailnet: Schema.optionalKey(ComputeTailnet),
});
type Managed = typeof Managed.Type;

/** A mark sent to a provider whose answer may be lost: a name for sbx, a label for Boat. */
const Claim = Schema.Struct({
  adapterId: ComputeAdapterId,
  name: Schema.String,
  expiresAtMs: NonNegativeInt,
});
type Claim = typeof Claim.Type;
const Saved = Schema.fromJsonString(
  Schema.Struct({ sandboxes: Schema.Array(Managed), claims: Schema.Array(Claim) }),
);
const readSaved = Schema.decodeEffect(Saved);
const writeSaved = Schema.encodeEffect(Saved);

/** One connection to a worker. */
interface Line {
  readonly channel: ComputeWorkerChannel;
  readonly scope: Scope.Scope;
  /** When anything last came in. */
  heardAtMs: number;
  /** The latest measurement, and the one under way. */
  sample: ComputeSandboxTarget["sample"];
  asking: Fiber.Fiber<void> | null;
}

interface Session {
  /** What its create returned, which saves the first attempt a listing. */
  created: SandboxRow | null;
  line: Line | null;
  /** The next channel, or why there will be none. */
  next: Deferred.Deferred<ComputeWorkerChannel, ComputeFailure>;
  /** When the connection was lost. Null while its create is under way. */
  waitingSince: number | null;
  fiber: Fiber.Fiber<void> | null;
}

/** What a guest says of itself before it runs anything. */
interface Guest {
  readonly bootId: string;
  readonly uptime: number;
  readonly machine: string;
  readonly node: string;
}

const nextChannel = Deferred.make<ComputeWorkerChannel, ComputeFailure>();

/** The sandbox ended or was started again since. Nothing T3 left running in it is there any more. */
const lost = failure("unavailable", "generation");
const isLost = (error: { readonly _tag: string; readonly reason?: unknown }) =>
  error._tag === "ComputeFailure" && error.reason === lost.reason;
const isBusy = (error: { readonly _tag: string; readonly code?: unknown }) =>
  error._tag === "ComputeFailure" && error.code === "busy";

export interface DriverOptions {
  readonly environmentId: EnvironmentId;
  readonly sbx: string;
  readonly boat: string;
  readonly worker: WorkerBundle | null;
  readonly node: NodeCopy;
}

export class ComputeDrivers extends Context.Service<ComputeDrivers, ComputeTransport>()(
  "t3/compute/Drivers/ComputeDrivers",
) {}

export const make = Effect.fn("ComputeDrivers.make")(function* (options: DriverOptions) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const hostBuild = NODE_BUILDS[(yield* Architecture) === "arm64" ? "aarch64" : "x86_64"];
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const instances = new Map<
    ComputeAdapterId,
    Pick<ComputeAdapter, "provider" | "instanceId"> & { readonly driver: SandboxProvider }
  >();
  const add = (provider: ComputeProvider, driver: SandboxProvider) => {
    const instanceId = ComputeProviderInstanceId.make(provider);
    instances.set(newAdapterId(instanceId, options.environmentId), {
      provider,
      instanceId,
      driver,
    });
  };
  add("sbx", yield* makeSbx(options.sbx));
  add("boat", yield* makeBoat(options.boat));
  const sessions = new Map<string, Session>();
  const filePath = path.join(stateDir, "compute-sandboxes.json");
  const saving = yield* Semaphore.make(1);
  const upload = yield* makeUpload;
  const uploads = path.join(stateDir, "compute-uploads");
  /** Removes what never got its final chunk, of one sandbox or of an earlier server. */
  const clearUploads = (folder: string) =>
    fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* clearUploads(uploads);

  const startedAt = yield* Clock.currentTimeMillis;
  const empty: typeof Saved.Type = { sandboxes: [], claims: [] };
  const read = yield* fs.exists(filePath).pipe(
    Effect.flatMap((exists) =>
      exists ? fs.readFileString(filePath).pipe(Effect.flatMap(readSaved)) : Effect.succeed(empty),
    ),
    Effect.tapError(() =>
      Effect.logError(
        "T3 can't read its list of sandboxes, so it won't create or stop any, not even at their deadlines. Repair the file, or remove it once none of them runs, then restart.",
        { filePath },
      ),
    ),
    Effect.option,
  );
  const saved = Option.getOrElse(read, () => empty);
  // `unavailable` would read as a lost answer. This one says that nothing was done.
  const noStorage = failure("unsupported_surface", "storage");
  // The unread file may hold deadlines of running sandboxes, so nothing may replace it.
  const stored = Option.isSome(read) ? Effect.void : Effect.fail(noStorage);
  const kept = (row: { readonly expiresAtMs: number }) =>
    row.expiresAtMs > startedAt - KEEP_ENDED_MS;
  const managed = new Map(saved.sandboxes.filter(kept).map((row) => [row.targetId, row]));
  const claims = new Map(saved.claims.filter(kept).map((claim) => [claim.name, claim]));
  /** Marks of creates this server is still waiting for. */
  const creating = new Set<string>();
  const recovering = yield* Semaphore.make(1);
  const save = Effect.suspend(() =>
    writeSaved({ sandboxes: [...managed.values()], claims: [...claims.values()] }),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideContext(files),
    saving.withPermits(1),
    Effect.mapError(() => failure("outcome_unknown", "storage")),
  );

  /** Whether that changed anything. */
  const setTailnet = Effect.fnUntraced(function* (sandbox: Managed, next: ComputeTailnet | null) {
    const current = managed.get(sandbox.targetId);
    if (!current || !sameTarget(current, sandbox) || (!next && !current.tailnet)) return false;
    const { tailnet: _, ...rest } = current;
    managed.set(sandbox.targetId, { ...rest, ...(next && { tailnet: next }) });
    yield* save;
    return true;
  });

  const instanceOf = Effect.fnUntraced(function* ({ adapterId }: Pick<Managed, "adapterId">) {
    const instance = instances.get(adapterId);
    if (!instance) return yield* failure("unsupported_surface", "provider");
    return instance;
  });
  const find = (sandbox: Managed) =>
    instanceOf(sandbox).pipe(
      Effect.flatMap(({ driver }) => driver.list),
      Effect.map((rows) =>
        rows.find(
          (row) => row.resourceId === sandbox.resourceId && row.createdAt === sandbox.createdAt,
        ),
      ),
    );
  const close = Effect.fn("ComputeDrivers.close")(function* (sandbox: Managed) {
    const session = sessions.get(sandbox.targetId);
    if (session?.fiber) yield* Fiber.interrupt(session.fiber);
  });
  const halt: (sandbox: Managed) => Effect.Effect<void, ComputeFailure> = Effect.fn(
    "ComputeDrivers.halt",
  )(function* (sandbox) {
    const row = yield* find(sandbox);
    if (!row || row.status === "stopped") return;
    // Forgotten first: a script that finds the sandbox restarted stops it, which comes here again.
    if (yield* setTailnet(sandbox, null).pipe(Effect.orElseSucceed(() => true)))
      yield* execIn(sandbox, Tailnet.leave, { row }).pipe(
        Effect.timeout("10 seconds"),
        Effect.ignore,
      );
    yield* (yield* instanceOf(sandbox)).driver.stop(row);
  });

  const stopAgain = (sandbox: Managed) =>
    halt(sandbox).pipe(
      Effect.retry({ times: 5, schedule: Schedule.spaced("10 seconds") }),
      Effect.ignore,
    );

  const haltClaimed = Effect.fn("ComputeDrivers.haltClaimed")(function* (claim: Claim) {
    if (claims.get(claim.name) !== claim) return;
    const { driver } = yield* instanceOf(claim);
    const row = (yield* driver.list).find((row) => row.claim === claim.name);
    // The provider may still be working on a create whose client gave up.
    if (!row) return yield* failure("busy", "provider");
    if (row.status !== "stopped") yield* driver.stop(row);
  });

  // Local sandboxes have no lifetime of their own, and Boat's is only a second line of defence.
  const atDeadline = Effect.fn("ComputeDrivers.atDeadline")(function* (
    { expiresAtMs }: { readonly expiresAtMs: number },
    stop: Effect.Effect<void, ComputeFailure>,
  ) {
    yield* Effect.sleep(Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis)));
    yield* stop.pipe(
      Effect.retry({ times: 60, schedule: Schedule.spaced("1 minute") }),
      Effect.ignore,
    );
  });
  const expire = (sandbox: Managed) =>
    atDeadline(sandbox, close(sandbox).pipe(Effect.andThen(halt(sandbox)))).pipe(
      Effect.forkIn(scope),
    );
  const expireClaim = (claim: Claim) =>
    atDeadline(claim, haltClaimed(claim)).pipe(Effect.forkIn(scope));
  yield* Effect.forEach(managed.values(), expire, { discard: true });
  yield* Effect.forEach(claims.values(), expireClaim, { discard: true });

  /**
   * Starts a root script in a running sandbox, which waits for its `answer`. The provider's exec
   * would start a sandbox that stopped after `row` was listed, so the guest's boot has to prove to
   * be older than this call.
   */
  const enter = Effect.fn("ComputeDrivers.enter")(function* (
    sandbox: Managed,
    script: string,
    listed: SandboxRow | null = null,
  ) {
    const askedAt = yield* Clock.currentTimeNanos;
    const row = listed ?? (yield* find(sandbox));
    if (!row || ENDED.has(row.status)) return yield* lost;
    if (row.status === "starting") return yield* failure("busy", "provider");
    if (row.status !== "running") return yield* failure("unavailable", "provider");
    const { driver } = yield* instanceOf(sandbox);
    const { command, args } = driver.shell(row, BOOT_GUARD + script);
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { forceKillAfter: "2 seconds" }),
    );
    const booted = yield* Deferred.make<Guest, ComputeFailure>();
    const answered = yield* Deferred.make<Stream.Stream<Uint8Array, unknown>>();
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const [, bootId, uptime, machine, node] =
          /^t3-boot ([0-9a-f-]{36}) (\d+\.\d+) (\S+) (\S+)$/.exec(line) ?? [];
        return bootId && machine && node
          ? Deferred.succeed(booted, { bootId, uptime: Number(uptime), machine, node })
          : Effect.void;
      }),
      Effect.ignore,
      Effect.andThen(Deferred.fail(booted, failure("unavailable", "channel"))),
      Effect.forkScoped,
    );
    yield* Stream.unwrap(Deferred.await(answered)).pipe(
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    const guest = yield* Deferred.await(booted).pipe(Effect.timeout("1 minute"));
    const sinceAsked = Number((yield* Clock.currentTimeNanos) - askedAt) / 1e9;
    if (guest.uptime <= sinceAsked) {
      // It stopped after the listing and this exec started it, which nobody asked for.
      yield* stopAgain(sandbox);
      return yield* lost;
    }
    if (sandbox.bootId && guest.bootId !== sandbox.bootId) return yield* lost;
    const answer = (input: Stream.Stream<Uint8Array, unknown>) => Deferred.succeed(answered, input);
    return { child, guest, answer };
  });

  /** Runs a root script to its end, with `input` for it to read. Returns its exit code. */
  const execIn = Effect.fn("ComputeDrivers.execIn")(function* (
    sandbox: Managed,
    script: string,
    { input, row }: { readonly input?: Uint8Array; readonly row?: SandboxRow } = {},
  ) {
    const { child, answer } = yield* enter(sandbox, script, row);
    yield* answer(Stream.make(go(), ...(input ? [input] : [])));
    return yield* child.exitCode;
  }, Effect.scoped);

  /** The same, and fails if the script does. */
  const runIn = Effect.fn("ComputeDrivers.runIn")(
    function* (sandbox: Managed, script: string) {
      if ((yield* execIn(sandbox, script)) !== 0) return yield* failure("unavailable", "provider");
    },
    Effect.timeout("2 minutes"),
    Effect.mapError(() => failure("unavailable", "provider")),
  );

  /**
   * Returns once the worker is silent although a new connection to its sandbox works. While that
   * fails too, the old connection may come back, and replacing the worker would end its jobs.
   */
  const silence = Effect.fn("ComputeDrivers.silence")(function* (sandbox: Managed, line: Line) {
    const answers = measure(sandbox, line);
    let missed = 0;
    while (true) {
      yield* Effect.sleep("15 seconds");
      missed = (yield* answers) ? 0 : missed + 1;
      if (missed < 3) continue;
      const reached = yield* enter(sandbox, "").pipe(
        Effect.scoped,
        Effect.as(true),
        Effect.catch((error) => Effect.succeed(isLost(error))),
      );
      if (reached && !(yield* answers)) return;
    }
  });

  /** Node as the host keeps it, or null where the guest has it or does better to download it. */
  const nodeFor = Effect.fn("ComputeDrivers.nodeFor")(
    function* (sandbox: Managed, guest: Guest) {
      const { driver } = yield* instanceOf(sandbox);
      if (guest.node === `v${NODE}` || !driver.local) return null;
      if (guest.machine !== "x86_64" && guest.machine !== "aarch64") return null;
      const file = yield* options.node(NODE_BUILDS[guest.machine]);
      return { size: Number((yield* fs.stat(file)).size), bytes: fs.stream(file) };
    },
    Effect.orElseSucceed(() => null),
  );

  /** Puts a new worker in a running sandbox and holds its pipe open until it breaks. */
  const serve = Effect.fn("ComputeDrivers.serve")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
    session: Session,
  ) {
    const { targetId, generation } = sandbox;
    const target = { targetId, generation };
    const { created } = session;
    session.created = null;
    const script = start(target, operationId());
    const { child, guest, answer } = yield* enter(sandbox, script, created).pipe(
      Effect.catchIf(isBusy, () =>
        enter(sandbox, script).pipe(
          Effect.retry({ while: isBusy, times: 300, schedule: Schedule.spaced("1 second") }),
        ),
      ),
    );
    const known: Managed = { ...sandbox, bootId: guest.bootId };
    if (!sandbox.bootId) {
      managed.set(targetId, { ...(managed.get(targetId) ?? sandbox), bootId: guest.bootId });
      yield* save;
    }
    const node = yield* nodeFor(sandbox, guest);
    const { bytes, send } = yield* frameStream;
    yield* answer(
      Stream.make(go(bundle.length, node?.size), bundle).pipe(
        Stream.concat(node ? node.bytes : Stream.empty),
        Stream.concat(bytes),
      ),
    );
    let line: Line | null = null;
    const { channel, closed } = yield* connectWorker({
      incoming: child.stdout.pipe(
        Stream.tap(() =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            if (line) line.heardAtMs = now;
          }),
        ),
      ),
      target,
      send,
      within: "6 minutes",
    });
    const { put } = (yield* instanceOf(sandbox)).driver;
    const request = !put
      ? channel.request
      : upload(path.join(uploads, targetId), {
          put: (from, to) => put(sandbox.resourceId, from, to),
          request: channel.request,
          run: (script) => runIn(known, script),
        });
    line = {
      channel: { ...channel, request },
      scope: yield* Effect.scope,
      heardAtMs: yield* Clock.currentTimeMillis,
      sample: null,
      asking: null,
    };
    session.line = line;
    yield* Deferred.succeed(session.next, line.channel);
    yield* Effect.raceFirst(closed, silence(known, line));
  }, Effect.scoped);

  /** Keeps a worker in the sandbox until that is lost. Only a create that never had one stops it. */
  const hold = Effect.fn("ComputeDrivers.hold")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
    session: Session,
  ) {
    const { targetId } = sandbox;
    for (let tries = 0; ; tries++) {
      const startedAt = yield* Clock.currentTimeMillis;
      const error = yield* serve(managed.get(targetId) ?? sandbox, bundle, session).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error)),
      );
      const now = yield* Clock.currentTimeMillis;
      const reason = {
        targetId,
        code: error?._tag === "ComputeFailure" ? error.code : error?._tag,
      };
      if (session.line) {
        session.line = null;
        session.next = yield* nextChannel;
        session.waitingSince = now;
        if (now - startedAt > CONNECTING_MS) tries = 0;
      }
      if (session.waitingSince === null) {
        yield* Effect.logWarning("A new sandbox's worker did not start", reason);
        return yield* stopAgain(sandbox);
      }
      if (error && isLost(error))
        return yield* Effect.logWarning("A sandbox ended, or was started again", { targetId });
      if (tries === 0)
        yield* Effect.logWarning("Lost the connection to a sandbox, connecting again", reason);
      yield* Effect.sleep(Math.min(500 * 2 ** tries, MAX_RETRY_MS));
    }
  });

  const open = Effect.fn("ComputeDrivers.open")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
    created: SandboxRow | null,
  ) {
    const { targetId } = sandbox;
    const session: Session = {
      created,
      line: null,
      next: yield* nextChannel,
      waitingSince: created ? null : startedAt,
      fiber: null,
    };
    sessions.set(targetId, session);
    session.fiber = yield* hold(sandbox, bundle, session).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          sessions.delete(targetId);
          return Deferred.fail(session.next, lost);
        }).pipe(Effect.andThen(clearUploads(path.join(uploads, targetId)))),
      ),
      Effect.forkIn(scope, { startImmediately: false }),
    );
  });

  const sampleOf = Effect.fn("ComputeDrivers.sample")(function* (
    sandbox: Managed,
    channel: ComputeWorkerChannel,
  ) {
    // The guest's clock may differ from ours, and freshness is judged against ours.
    const sampledAtMs = yield* Clock.currentTimeMillis;
    const request: ComputeWorkerRequest = {
      version: 1,
      operationId: operationId(),
      target: { targetId: sandbox.targetId, generation: sandbox.generation },
      context: {
        threadId: ThreadId.make("compute-inventory"),
        bindingRevision: 0,
        policyRevision: 1,
        workspaceId: ComputeWorkspaceId.make("compute-inventory"),
        roots: ["/"],
      },
      command: { kind: "sample" },
    };
    const result = yield* channel.request(request).pipe(Effect.timeout("1 minute"));
    return result.kind === "sample"
      ? { ...result.sample, sampledAtMs, receivedAtMs: sampledAtMs }
      : null;
  });

  /**
   * Asks for a new measurement and answers whether the worker is there. While a copy fills the line,
   * a measurement comes late, but whatever else comes in is as good a sign of life.
   */
  const measure = Effect.fn("ComputeDrivers.measure")(function* (sandbox: Managed, line: Line) {
    line.asking ??= yield* sampleOf(sandbox, line.channel).pipe(
      Effect.map((sample) => {
        line.sample = sample ?? line.sample;
      }),
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          line.asking = null;
        }),
      ),
      Effect.forkIn(line.scope, { startImmediately: false }),
    );
    yield* Fiber.await(line.asking).pipe(Effect.timeoutOption("5 seconds"));
    return (yield* Clock.currentTimeMillis) - line.heardAtMs < SILENT_MS;
  });

  /** What a sandbox without an answering worker is doing. */
  const waiting = Effect.fnUntraced(function* (session: Session | null | undefined) {
    if (!session) return "lost";
    if (session.line) return "unreachable";
    const { waitingSince } = session;
    const now = yield* Clock.currentTimeMillis;
    return waitingSince !== null && now - waitingSince > CONNECTING_MS
      ? "unreachable"
      : "connecting";
  });

  /** Sandboxes with a join under way. One an earlier server began isn't among them. */
  const joining = new Set<string>();
  /** Takes a sandbox off the tailnet. One that ended is off already. */
  const depart = Effect.fn("ComputeDrivers.depart")(function* (sandbox: Managed) {
    const row = yield* find(sandbox);
    if (row && !ENDED.has(row.status)) yield* runIn(sandbox, Tailnet.leave);
    yield* setTailnet(sandbox, null);
  });

  const supported = Effect.fn("ComputeDrivers.supported")(function* (
    { adapter }: Pick<ComputeRoute, "adapter">,
    capability: "inventory" | "create",
  ) {
    const { driver } = yield* instanceOf(adapter);
    if ((capability === "create" && !options.worker) || !(yield* driver.available))
      return yield* failure("unsupported_surface", "provider");
    return driver;
  });

  const own = (route: ComputeRoute, target: Parameters<ComputeTransport["stop"]>[1]) => {
    const sandbox = managed.get(target.targetId);
    return sandbox && sandbox.adapterId === route.adapter.adapterId && sameTarget(sandbox, target)
      ? Effect.succeed(sandbox)
      : Effect.fail(failure("denied", "generation"));
  };

  const targetOf = (
    { adapter: { environmentId, provider } }: ComputeRoute,
    { targetId, generation, adapterId, resourceId, product, expiresAtMs, cost, tailnet }: Managed,
    row: SandboxRow,
  ) =>
    ({
      kind: "sandbox",
      targetId,
      generation,
      adapterId,
      environmentId,
      provider,
      resourceId,
      product,
      name: row.name.trim().slice(0, 256) || resourceId,
      status: row.status,
      channelReady: false,
      connection: "connecting",
      lastPingAtMs: null,
      expiresAtMs,
      sample: null,
      cost,
      ...(tailnet && { tailnet }),
    }) satisfies ComputeSandboxTarget;

  /** From here on the sandbox is T3's own, until it ends. */
  const adopt = Effect.fn("ComputeDrivers.adopt")(function* (
    route: ComputeRoute,
    worker: WorkerBundle,
    row: SandboxRow,
    { product, expiresAtMs, cost }: Pick<Managed, "product" | "expiresAtMs" | "cost">,
  ) {
    const { adapterId } = route.adapter;
    const { resourceId, createdAt } = row;
    const targetId = ComputeTargetId.make(fingerprint([adapterId, resourceId]));
    const sandbox: Managed = {
      adapterId,
      targetId,
      generation: (managed.get(targetId)?.generation ?? 0) + 1,
      resourceId,
      createdAt,
      product,
      expiresAtMs,
      cost,
    };
    managed.set(targetId, sandbox);
    if (row.claim) claims.delete(row.claim);
    yield* expire(sandbox);
    yield* save;
    yield* open(sandbox, worker, row);
    return targetOf(route, sandbox, row);
  });

  if (options.worker)
    for (const sandbox of managed.values())
      if (sandbox.expiresAtMs > startedAt) yield* open(sandbox, options.worker, null);

  return ComputeDrivers.of({
    enrolled: Effect.fn("ComputeDrivers.enrolled")(function* (environmentId, adapterId) {
      const { provider, instanceId, driver } = yield* instanceOf({ adapterId });
      if (!(yield* driver.available)) return yield* failure("unsupported_surface", "provider");
      return {
        adapterId,
        environmentId,
        linkId: null,
        provider,
        instanceId,
        revision: 1,
        name: driver.label,
        enabled: true,
        capabilities: [
          "inventory",
          ...(options.worker ? (["channel", "create", "stop"] as const) : []),
        ],
      } satisfies ComputeAdapter;
    }),

    inventory: Effect.fn("ComputeDrivers.inventory")(function* (route) {
      // Without the file nothing tells which are T3's, and one left out counts as deleted.
      yield* stored;
      const rows = yield* (yield* supported(route, "inventory")).list;
      if (new Set(rows.map((row) => row.resourceId)).size !== rows.length)
        return yield* failure("unavailable", "protocol");
      const found = yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const targetId = ComputeTargetId.make(
            fingerprint([route.adapter.adapterId, row.resourceId]),
          );
          const known = managed.get(targetId);
          if (!known || known.createdAt !== row.createdAt) return [];
          const session = ENDED.has(row.status) ? null : sessions.get(targetId);
          const line = session?.line;
          const sample = line && (yield* measure(known, line)) ? line.sample : null;
          return [
            {
              ...targetOf(route, known, row),
              channelReady: sample !== null,
              connection: sample ? "ready" : yield* waiting(session),
              lastPingAtMs: sample?.sampledAtMs ?? null,
              sample,
            } satisfies ComputeSandboxTarget,
          ];
        }),
        { concurrency: 4 },
      );
      return found.flat();
    }),

    create: Effect.fn("ComputeDrivers.create")(function* (route, input) {
      const { adapterId } = route.adapter;
      yield* stored;
      const provider = yield* supported(route, "create");
      if (!options.worker || input.adapterId !== adapterId)
        return yield* failure("unsupported_surface", "provider");
      const mark = provider.mark(input.operationId);
      const now = yield* Clock.currentTimeMillis;
      const expiresAtMs = Math.min(input.validUntilMs, now + input.ttlSeconds * 1000);
      const ttlSeconds = Math.floor((expiresAtMs - now) / 1000);
      if (ttlSeconds < 1) return yield* failure("budget_exceeded", "expired");
      const cost = yield* provider.quote(input, expiresAtMs);
      // Has it at hand by the time that the sandbox runs.
      if (provider.local) yield* options.node(hostBuild).pipe(Effect.ignore, Effect.forkIn(scope));
      let sent = false;
      creating.add(mark);
      const row = yield* provider
        .create(input, ttlSeconds, (name) =>
          Effect.gen(function* () {
            // An earlier create with this mark may still be under way at the provider.
            if (claims.has(name)) return yield* failure("request_conflict", "idempotency");
            const claim: Claim = { adapterId, name, expiresAtMs };
            claims.set(name, claim);
            yield* save.pipe(
              Effect.tapError(() => Effect.sync(() => claims.delete(name))),
              Effect.mapError(() => noStorage),
            );
            yield* expireClaim(claim);
            sent = true;
          }),
        )
        .pipe(
          // Alone, `unavailable` reads as a lost answer and would keep the money reserved.
          Effect.mapError((error) =>
            !sent && error.code === "unavailable" && error.reason !== "signed_out"
              ? failure("unavailable", "quota")
              : error,
          ),
          Effect.ensuring(Effect.sync(() => creating.delete(mark))),
        );
      return yield* adopt(route, options.worker, row, {
        product: input.product,
        expiresAtMs,
        cost,
      });
    }, Effect.uninterruptible),

    recover: Effect.fn("ComputeDrivers.recover")(function* (route, input) {
      yield* stored;
      const provider = yield* supported(route, "create");
      const { worker } = options;
      const { adapterId, product, operationId } = input;
      if (!worker || adapterId !== route.adapter.adapterId)
        return yield* failure("unsupported_surface", "provider");
      const mark = provider.mark(operationId);
      const none = failure("not_found", "provider");
      // It was made, so it cost something, but it is no use to anyone now.
      const ended = failure("not_found", "expired");
      const look = Effect.gen(function* () {
        if (creating.has(mark)) return yield* failure("busy", "provider");
        const row = (yield* provider.list).find((row) => row.claim === mark);
        const claim = claims.get(mark);
        if (!row) return yield* claim ? none : Effect.succeed(null);
        const known = managed.get(ComputeTargetId.make(fingerprint([adapterId, row.resourceId])));
        const mine = known?.createdAt === row.createdAt ? known : null;
        if (!mine && !claim) return yield* failure("unavailable", "generation");
        if (ENDED.has(row.status)) return yield* ended;
        if (row.product !== product) return yield* failure("unavailable", "protocol");
        const expiresAtMs = mine?.expiresAtMs ?? claim?.expiresAtMs ?? 0;
        const cost = mine?.cost ?? (yield* provider.quote(input, expiresAtMs));
        if (!mine) return yield* adopt(route, worker, row, { product, expiresAtMs, cost });
        return targetOf(route, mine, row);
      }).pipe(recovering.withPermits(1), Effect.uninterruptible);
      const found = yield* look.pipe(
        Effect.retry({
          while: (error) => error === none,
          times: 5,
          schedule: Schedule.spaced("1 second"),
        }),
        Effect.tapError((error) => {
          const claim = claims.get(mark);
          return error === none && claim
            ? haltClaimed(claim).pipe(
                Effect.retry({ times: 90, schedule: Schedule.spaced("10 seconds") }),
                Effect.ignore,
                Effect.forkIn(scope),
              )
            : Effect.void;
        }),
      );
      return found ?? (yield* none);
    }),

    stop: Effect.fn("ComputeDrivers.stop")(function* (route, target) {
      yield* stored;
      yield* supported(route, "create");
      const sandbox = yield* own(route, target);
      yield* close(sandbox);
      yield* halt(sandbox);
    }),

    join: Effect.fn("ComputeDrivers.join")(function* (route, { target, level, name, key }) {
      yield* stored;
      yield* supported(route, "create");
      const sandbox = yield* own(route, target);
      if (joining.has(sandbox.targetId)) return yield* failure("busy", "provider");
      const tailnet: ComputeTailnet = { level, name, state: "joining" };
      const mine = () => managed.get(sandbox.targetId)?.tailnet === tailnet;
      joining.add(sandbox.targetId);
      yield* Effect.gen(function* () {
        const row = yield* find(sandbox);
        if (!row || ENDED.has(row.status)) return yield* lost;
        yield* setTailnet(sandbox, tailnet);
        yield* (yield* instanceOf(sandbox)).driver.openTailnet?.(row) ?? Effect.void;
        const code = yield* execIn(sandbox, Tailnet.join(level, name), {
          input: new TextEncoder().encode(`${Redacted.value(key)}\n`),
          row,
        });
        if (code === Tailnet.NOT_FETCHED) return yield* failure("unavailable", "policy");
        if (code === Tailnet.NOT_ADMITTED) return yield* failure("denied", "permission");
        if (code !== 0 || !mine()) return yield* failure("unavailable", "provider");
        yield* setTailnet(sandbox, { ...tailnet, state: "joined" });
      }).pipe(
        Effect.timeout("2 minutes"),
        Effect.mapError((error) =>
          error._tag === "ComputeFailure" ? error : failure("unavailable", "provider"),
        ),
        // Also after a `leave` meanwhile, which may have come before the daemon started.
        Effect.onError(() => depart(sandbox).pipe(Effect.ignore)),
        Effect.ensuring(Effect.sync(() => joining.delete(sandbox.targetId))),
      );
    }),

    leave: Effect.fn("ComputeDrivers.leave")(function* (route, target) {
      yield* stored;
      const sandbox = yield* own(route, target);
      if (managed.get(sandbox.targetId)?.tailnet) yield* depart(sandbox);
    }),

    channel: Effect.fn("ComputeDrivers.channel")(function* (route, target) {
      yield* stored;
      const sandbox = yield* own(route, target);
      if (sandbox.expiresAtMs <= (yield* Clock.currentTimeMillis))
        return yield* failure("unavailable", "expired");
      const session = sessions.get(sandbox.targetId);
      if (!session) return yield* lost;
      if (session.line) return session.line.channel;
      const unreached = Effect.fail(failure("unavailable", "channel"));
      if ((yield* waiting(session)) === "unreachable") return yield* unreached;
      return yield* Deferred.await(session.next).pipe(
        Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => unreached }),
      );
    }),
  });
});

// The server can't start without this layer, so nothing in it may fail.
export const layer = Layer.effect(
  ComputeDrivers,
  Effect.gen(function* () {
    return yield* make({
      environmentId: yield* (yield* ServerEnvironment).getEnvironmentId,
      sbx: "sbx",
      boat: "boat",
      worker: yield* workerBundle,
      node: yield* makeNodeCopy,
    });
  }),
) satisfies Layer.Layer<ComputeDrivers, never, unknown>;
