// The sandbox providers installed on this host, for the local controller and for a linked main.
// Each running sandbox this server created is held by one session, which attaches a new worker after
// a restart or a dropped connection. Nothing here starts or wakes a sandbox that stopped.
import {
  COMPUTE_STOP_AHEAD_MS,
  ComputeAdapterId,
  ComputeReuseCost,
  ComputeTargetId,
  type ComputeAdapter,
  type ComputeFailure,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ComputeWorkerRequest,
  ComputeWorkspaceId,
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import type { ComputeRoute, ComputeTransport, ComputeWorkerChannel } from "./ComputePorts.ts";
import { ComputeStore } from "./ComputeStore.ts";
import {
  digest,
  endingAt,
  failure,
  fingerprint,
  operationId,
  sameTarget,
  STOP_FAILED_MS,
} from "./Core.ts";
import { makeInstances, type ComputeInstances, type InstanceOptions } from "./Instances.ts";
import { GIVEN_UP_AFTER } from "./Limits.ts";
import type { SandboxRow } from "./SandboxProvider.ts";
import {
  BOOT_GUARD,
  go,
  NO_DISK,
  NODE,
  NODE_BUILDS,
  start,
  workerPath,
} from "./worker/Bootstrap.ts";
import { makeUpload } from "./Upload.ts";
import { workerBundle, type WorkerBundle } from "./worker/Bundle.ts";
import { connectWorker, frameStream } from "./worker/Host.ts";
import { makeNodeCopy, type NodeCopy } from "./worker/NodeCopy.ts";

const KEEP_ENDED_MS = 7 * 24 * 60 * 60 * 1000;
const CONNECTING_MS = 60_000;
const MAX_RETRY_MS = 30_000;
/** How often a worker that never started is tried again, and until when after its create. */
const FIRST_RETRIES = 3;
const FIRST_RETRY_MS = 5 * 60_000;
const SILENT_MS = 15_000;
/** Looks further apart than this don't tell that nothing answered between them. */
const LOOKS_WITHIN_MS = 2 * 60_000;
/** How long one that was silent has to answer before its earlier silence no longer counts. */
const STEADY_MS = 30_000;
export const STOP_AHEAD_MS = COMPUTE_STOP_AHEAD_MS;
/** The longest wait before one that runs past its time is asked to stop once more. */
const STOP_AGAIN_MS = 15 * 60_000;
/** How long after its time a create without an answer may still turn up. */
const TURNS_UP_MS = 60 * 60_000;
/** The same for a sandbox, which another sign-in of the machine may leave out of the listing. */
const COMES_BACK_MS = 24 * 60 * 60_000;
const ENDED = new Set(["stopping", "stopped", "failed", "deleted"]);
/** `asked` is the only answer after which it was still running. */
type Halt = "ended" | "missing" | "stopping" | "asked";

/** A sandbox this server created. The provider's own name for it is never proof of that. */
const Managed = Schema.Struct({
  adapterId: ComputeAdapterId,
  targetId: ComputeTargetId,
  generation: PositiveInt,
  resourceId: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
  product: Schema.String,
  docker: Schema.optionalKey(Schema.Literal(true)),
  ownDisk: Schema.optionalKey(Schema.Literal(true)),
  expiresAtMs: NonNegativeInt,
  cost: ComputeReuseCost,
  /** The boot T3 first reached it in. Another one means that it stopped in between. */
  bootId: Schema.optionalKey(Schema.String),
  /** What its create was marked with. */
  mark: Schema.optionalKey(Schema.String),
  /** Set while it is given up, so that a restart of T3 doesn't begin to wait for it again. */
  silentSinceMs: Schema.optionalKey(NonNegativeInt),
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
  /** Done once its sandbox is given up: whoever still waits for an answer has to hear that. */
  readonly over: Deferred.Deferred<void>;
}

interface Session {
  /** What its create returned, which saves the first attempt a listing. */
  created: SandboxRow | null;
  line: Line | null;
  /** The next channel, or why there will be none. */
  next: Deferred.Deferred<ComputeWorkerChannel, ComputeFailure>;
  /** When the connection was lost. Null while its create is under way. */
  waitingSince: number | null;
  /**
   * The first of the looks in a row that found it running and got no answer, and the latest look.
   * An answer ends the row only once it has lasted: `answersSinceMs` is when that began.
   */
  silent: {
    readonly sinceMs: number;
    readonly lookedAtMs: number;
    readonly answersSinceMs?: number;
  } | null;
  fiber: Fiber.Fiber<void> | null;
  /** The latest worker came by the provider's command and hasn't answered, so it may be damaged. */
  doubtful: boolean;
  /** How far the latest attempt came and what it read, for the log. */
  attempt: Attempt;
}

interface Attempt {
  step: "reach" | "start";
  /** The first of its stdout, which should be the worker's first frame. */
  stdout?: string;
  /** The last line of its stderr. */
  stderr?: string;
}

/** Short, and without what could be a key or an address: a guest and a client can print anything. */
const quoted = (text: string) =>
  text
    .slice(0, 1000)
    .replace(/[\w+/=-]{20,}|\S+@\S+|[\w-]+(?:\.[\w-]+){2,}|[\da-f]*(?::[\da-f]*){2,}/gi, "…")
    .slice(0, 200);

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
const isFinal = (error: { readonly _tag: string; readonly code?: unknown }) =>
  isLost(error) ||
  (error._tag === "ComputeFailure" &&
    (error.code === "denied" || error.code === "unsupported_surface"));

export interface DriverOptions extends InstanceOptions {
  readonly worker: WorkerBundle | null;
  readonly node: NodeCopy;
}

/** The providers of this machine, and the accounts they work with. */
export interface ComputeLocalProviders extends Omit<ComputeInstances, "get"> {
  readonly capabilities: ComputeAdapter["capabilities"];
}

export class ComputeDrivers extends Context.Service<
  ComputeDrivers,
  ComputeTransport & ComputeLocalProviders
>()("t3/compute/Drivers/ComputeDrivers") {}

export const make = Effect.fn("ComputeDrivers.make")(function* (options: DriverOptions) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const hostBuild = NODE_BUILDS[(yield* Architecture) === "arm64" ? "aarch64" : "x86_64"];
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const { get, ...instances } = yield* makeInstances(options);
  const sessions = new Map<string, Session>();
  const filePath = path.join(stateDir, "compute-sandboxes.json");
  const saving = yield* Semaphore.make(1);
  const upload = yield* makeUpload;
  const uploads = path.join(stateDir, "compute-uploads");
  /** Removes what never got its final chunk, of one sandbox or of an earlier server. */
  const clearUploads = (folder: string) =>
    fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* clearUploads(uploads);
  const workerFile = path.join(uploads, "worker.tar");
  if (options.worker)
    yield* fs
      .makeDirectory(uploads, { recursive: true })
      .pipe(Effect.andThen(fs.writeFile(workerFile, options.worker)), Effect.ignore);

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

  const instanceOf = ({ adapterId }: Pick<Managed, "adapterId">) => get(adapterId);
  type Listing = Effect.Effect<ReadonlyArray<SandboxRow>, ComputeFailure>;
  const listOf = (row: Pick<Managed, "adapterId">): Listing =>
    Effect.flatMap(instanceOf(row), ({ driver }) => driver.list);
  const listings = new Map<ComputeAdapterId, Listing>();
  /** One listing for all timers that fire together, as after a restart. */
  const sharedList: typeof listOf = Effect.fnUntraced(function* ({ adapterId }) {
    const shared =
      listings.get(adapterId) ?? (yield* Effect.cachedWithTTL(listOf({ adapterId }), "5 seconds"));
    listings.set(adapterId, shared);
    return yield* shared;
  });
  const find = (sandbox: Managed, list = listOf) =>
    list(sandbox).pipe(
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
  /** When each was asked to stop, or first seen stopping. */
  const stopping = new Map<string, number>();
  const stopRow = Effect.fn("ComputeDrivers.stopRow")(function* (
    owner: Pick<Managed, "adapterId">,
    row: SandboxRow,
  ): Effect.fn.Return<Halt, ComputeFailure> {
    const { resourceId, status } = row;
    if (status !== "stopping" && ENDED.has(status)) {
      stopping.delete(resourceId);
      return "ended";
    }
    const now = yield* Clock.currentTimeMillis;
    if (status === "stopping") {
      // Asked again, a provider may start over with the stop that is under way.
      const since = stopping.get(resourceId) ?? now;
      stopping.set(resourceId, since);
      if (now - since < STOP_FAILED_MS) return "stopping";
    }
    yield* (yield* instanceOf(owner)).driver.stop(row);
    stopping.set(resourceId, now);
    return "asked";
  });
  const halt = Effect.fn("ComputeDrivers.halt")(function* (sandbox: Managed, list = listOf) {
    const row = yield* find(sandbox, list);
    return row ? yield* stopRow(sandbox, row) : "missing";
  });

  const stopAgain = (sandbox: Managed) =>
    halt(sandbox).pipe(
      Effect.retry({ times: 5, schedule: Schedule.spaced("10 seconds") }),
      Effect.ignore,
    );

  const haltClaimed = Effect.fn("ComputeDrivers.haltClaimed")(function* (
    claim: Claim,
    list: typeof listOf = listOf,
  ) {
    if (claims.get(claim.name) !== claim) return "ended";
    const row = (yield* list(claim)).find((row) => row.claim === claim.name);
    return row ? yield* stopRow(claim, row) : "missing";
  });

  /** Sandboxes whose stop at their end has begun. More time would come too late for them. */
  const ending = new Set<string>();
  const endingKey = ({ targetId, generation }: ComputeTargetRef) => `${targetId} ${generation}`;

  // Local sandboxes have no lifetime of their own, and Boat's is only a second line of defence.
  // The answer to a stop doesn't prove its end, so this goes on for as long as the listing shows it.
  const atDeadline = Effect.fn("ComputeDrivers.atDeadline")(function* (
    adapterId: ComputeAdapterId,
    endsAtMs: () => number,
    missingMs: number,
    stop: Effect.Effect<Halt, ComputeFailure>,
  ) {
    let expiresAtMs: number;
    // It can be extended during the wait.
    do {
      expiresAtMs = endsAtMs();
      const left = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
      yield* Effect.sleep(left - Math.min(STOP_AHEAD_MS, left / 10));
    } while (endsAtMs() > expiresAtMs);
    for (let wait = 60_000; ; wait = Math.min(2 * wait, STOP_AGAIN_MS)) {
      const found = yield* stop.pipe(Effect.orElseSucceed(() => "unknown" as const));
      const late = (yield* Clock.currentTimeMillis) - expiresAtMs;
      if (found === "ended") return;
      if (found === "missing" && late > missingMs) return;
      if (found === "unknown" && late > KEEP_ENDED_MS) return;
      if (found === "asked" && late > 0)
        yield* Effect.logWarning("A sandbox runs past its time. It was asked to stop again", {
          adapterId,
          minutes: Math.round(late / 60_000),
        });
      yield* Effect.sleep(wait);
    }
  });
  const expire = (sandbox: Managed) =>
    atDeadline(
      sandbox.adapterId,
      () => {
        const current = managed.get(sandbox.targetId);
        return (current && sameTarget(current, sandbox) ? current : sandbox).expiresAtMs;
      },
      COMES_BACK_MS,
      Effect.sync(() => ending.add(endingKey(sandbox))).pipe(
        Effect.andThen(close(sandbox)),
        Effect.andThen(halt(sandbox, sharedList)),
      ),
    ).pipe(Effect.forkIn(scope));
  const expireClaim = (claim: Claim) =>
    atDeadline(
      claim.adapterId,
      () => claim.expiresAtMs,
      TURNS_UP_MS,
      haltClaimed(claim, sharedList),
    ).pipe(Effect.forkIn(scope));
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
    attempt: Attempt | null = null,
  ) {
    const askedAt = yield* Clock.currentTimeNanos;
    const row = listed ?? (yield* find(sandbox));
    if (!row || ENDED.has(row.status)) return yield* lost;
    if (row.status === "starting") return yield* failure("busy", "provider");
    if (row.status !== "running") return yield* failure("unavailable", "provider");
    const { driver } = yield* instanceOf(sandbox);
    const { command, args, env } = driver.shell(row, BOOT_GUARD + script);
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        forceKillAfter: "2 seconds",
        ...(env && { env, extendEnv: true }),
      }),
    );
    const booted = yield* Deferred.make<Guest, ComputeFailure>();
    const answered = yield* Deferred.make<Stream.Stream<Uint8Array, unknown>>();
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const [, bootId, uptime, machine, node] =
          /^t3-boot ([0-9a-f-]{36}) (\d+\.\d+) (\S+) (\S+)$/.exec(line) ?? [];
        if (bootId && machine && node)
          return Deferred.succeed(booted, { bootId, uptime: Number(uptime), machine, node });
        if (line === NO_DISK)
          return Effect.logWarning("A sandbox got no disk of its own for its threads", {
            name: row.name,
            reason: attempt?.stderr,
          });
        if (attempt && line.trim()) attempt.stderr = quoted(line);
        return Effect.void;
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

  /** Runs a root script to its end, and fails if that does. */
  const runIn = Effect.fn("ComputeDrivers.runIn")(
    function* (sandbox: Managed, script: string) {
      const { child, answer } = yield* enter(sandbox, script);
      yield* answer(Stream.make(go()));
      if ((yield* child.exitCode) !== 0) return yield* failure("unavailable", "provider");
    },
    Effect.scoped,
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
    const attempt: Attempt = { step: "reach" };
    session.attempt = attempt;
    const { driver } = yield* instanceOf(sandbox);
    const owner = operationId();
    const script = start(target, owner, {
      docker: sandbox.docker === true,
      ownDisk: sandbox.ownDisk === true,
      local: driver.local,
      ownMemoryBytes: driver.ownMemoryBytes,
      worker: digest(bundle),
    });
    // The connection can take ten times as long, so it only brings the worker if this doesn't.
    const byCommand = session.doubtful ? undefined : driver.put;
    const brought = yield* Effect.suspend(
      () => byCommand?.(sandbox.resourceId, workerFile, workerPath(owner)) ?? Effect.fail(lost),
    ).pipe(Effect.timeout("10 seconds"), Effect.isSuccess, Effect.forkScoped);
    const { child, guest, answer } = yield* enter(sandbox, script, created, attempt).pipe(
      Effect.catchIf(isBusy, () =>
        enter(sandbox, script, null, attempt).pipe(
          Effect.retry({ while: isBusy, times: 300, schedule: Schedule.spaced("1 second") }),
        ),
      ),
    );
    attempt.step = "start";
    const known: Managed = { ...sandbox, bootId: guest.bootId };
    if (!sandbox.bootId) {
      managed.set(targetId, { ...(managed.get(targetId) ?? sandbox), bootId: guest.bootId });
      yield* save;
    }
    const node = yield* nodeFor(sandbox, guest);
    const { bytes, send } = yield* frameStream;
    session.doubtful = yield* Fiber.join(brought);
    yield* answer(
      (session.doubtful
        ? Stream.make(go(0, node?.size))
        : Stream.make(go(bundle.length, node?.size), bundle)
      ).pipe(Stream.concat(node ? node.bytes : Stream.empty), Stream.concat(bytes)),
    );
    let line: Line | null = null;
    const { channel, closed } = yield* connectWorker({
      incoming: child.stdout.pipe(
        Stream.tap((chunk) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            attempt.stdout ??= quoted(new TextDecoder().decode(chunk));
            if (line) line.heardAtMs = now;
          }),
        ),
      ),
      target,
      send,
      within: "6 minutes",
    });
    session.doubtful = false;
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
      over: yield* Deferred.make<void>(),
    };
    session.line = line;
    yield* Deferred.succeed(session.next, line.channel);
    yield* Effect.raceAllFirst([closed, silence(known, line), Deferred.await(line.over)]);
  }, Effect.scoped);

  /**
   * Keeps a worker in the sandbox until that is lost. Only a create that never had one stops it,
   * after a few more tries.
   */
  const hold = Effect.fn("ComputeDrivers.hold")(function* (
    sandbox: Managed,
    bundle: WorkerBundle,
    session: Session,
  ) {
    const { targetId } = sandbox;
    const createdAt = yield* Clock.currentTimeMillis;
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
        ...(error?._tag === "ComputeFailure" && { reason: error.reason }),
        ...(!session.line && session.attempt),
      };
      if (session.line) {
        session.line = null;
        session.next = yield* nextChannel;
        session.waitingSince = now;
        if (now - startedAt > CONNECTING_MS) tries = 0;
      }
      if (session.waitingSince === null) {
        const again =
          tries < FIRST_RETRIES && now - createdAt < FIRST_RETRY_MS && !(error && isFinal(error));
        yield* Effect.logWarning(
          `A new sandbox's worker did not start, ${again ? "trying again" : "stopping the sandbox"}`,
          reason,
        );
        if (!again) return yield* stopAgain(sandbox);
        yield* Effect.sleep(500 * 2 ** tries);
        continue;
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
      silent:
        sandbox.silentSinceMs === undefined
          ? null
          : { sinceMs: sandbox.silentSinceMs, lookedAtMs: Infinity },
      fiber: null,
      doubtful: false,
      attempt: { step: "reach" },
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

  /**
   * Since when a running sandbox has not answered, once that is long enough to give it up. Time in
   * which nobody looked doesn't count: T3 was off, its machine slept, or the provider was out of
   * reach too. The session goes on trying, and one that answers after all is back. One that only
   * answered for a moment has been silent since before that.
   */
  const givenUpSince = (session: Session, answers: boolean, now: number) => {
    const { silent, line, waitingSince } = session;
    // A create that never had a worker has its own end.
    if (!line && waitingSince === null) {
      session.silent = null;
      return null;
    }
    const before = silent && now - silent.lookedAtMs <= LOOKS_WITHIN_MS ? silent : null;
    if (answers) {
      const { sinceMs, answersSinceMs = now } = before ?? {};
      session.silent =
        sinceMs !== undefined && now - answersSinceMs < STEADY_MS
          ? { sinceMs, lookedAtMs: now, answersSinceMs }
          : null;
      return null;
    }
    const sinceMs = before?.sinceMs ?? now;
    session.silent = { sinceMs, lookedAtMs: now };
    return now - sinceMs >= GIVEN_UP_AFTER ? sinceMs : null;
  };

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
    sandbox: Managed,
    row: SandboxRow,
  ) => {
    const { targetId, generation, adapterId, resourceId, product, docker, ownDisk } = sandbox;
    const { expiresAtMs, cost } = sandbox;
    return {
      kind: "sandbox",
      targetId,
      generation,
      adapterId,
      environmentId,
      provider,
      resourceId,
      product,
      ...(docker && { docker }),
      ...(ownDisk && { ownDisk }),
      name: row.name.trim().slice(0, 256) || resourceId,
      status: row.status,
      channelReady: false,
      connection: "connecting",
      lastPingAtMs: null,
      expiresAtMs,
      sample: null,
      cost,
    } satisfies ComputeSandboxTarget;
  };

  /** From here on the sandbox is T3's own, until it ends. */
  const adopt = Effect.fn("ComputeDrivers.adopt")(function* (
    route: ComputeRoute,
    worker: WorkerBundle,
    row: SandboxRow,
    {
      product,
      docker,
      expiresAtMs,
      cost,
    }: Pick<Managed, "product" | "docker" | "expiresAtMs" | "cost">,
  ) {
    const { adapterId } = route.adapter;
    const { resourceId, createdAt } = row;
    const { ownDisk } = (yield* instanceOf(route.adapter)).driver;
    const targetId = ComputeTargetId.make(fingerprint([adapterId, resourceId]));
    const sandbox: Managed = {
      adapterId,
      targetId,
      generation: (managed.get(targetId)?.generation ?? 0) + 1,
      resourceId,
      createdAt,
      product,
      ...(docker && { docker }),
      ...(ownDisk && { ownDisk }),
      expiresAtMs,
      cost,
      ...(row.claim && { mark: row.claim }),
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

  const capabilities: ComputeAdapter["capabilities"] = [
    "inventory",
    ...(options.worker ? (["channel", "create", "stop"] as const) : []),
  ];

  return ComputeDrivers.of({
    ...instances,
    capabilities,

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
        capabilities,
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
          const answers = line ? yield* measure(known, line) : false;
          const sample = answers && line ? line.sample : null;
          const silentSinceMs =
            session && row.status === "running"
              ? givenUpSince(session, answers, yield* Clock.currentTimeMillis)
              : null;
          if (line && silentSinceMs !== null) yield* Deferred.succeed(line.over, undefined);
          const sandbox = managed.get(targetId);
          if (sandbox && (sandbox.silentSinceMs ?? null) !== silentSinceMs) {
            const { silentSinceMs: _, ...rest } = sandbox;
            managed.set(targetId, { ...rest, ...(silentSinceMs !== null && { silentSinceMs }) });
            yield* save.pipe(Effect.ignore({ log: true }));
          }
          return [
            {
              ...targetOf(route, known, row),
              channelReady: sample !== null,
              connection: sample
                ? "ready"
                : silentSinceMs !== null
                  ? "lost"
                  : yield* waiting(session),
              ...(silentSinceMs !== null && { silentSinceMs }),
              lastPingAtMs: sample?.sampledAtMs ?? null,
              sample,
            } satisfies ComputeSandboxTarget,
          ];
        }),
        // Each silent one takes seconds, and the listing has to be done before its caller gives up.
        { concurrency: 16 },
      );
      return found.flat();
    }),

    create: Effect.fn("ComputeDrivers.create")(function* (route, input, pay) {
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
        .create(
          input,
          ttlSeconds,
          (name) =>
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
          pay,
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
      const { adapterId, product, docker, operationId } = input;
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
        if (!mine)
          return yield* adopt(route, worker, row, {
            product,
            ...(docker && { docker }),
            expiresAtMs,
            cost,
          });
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
                // The provider may still be working on a create whose client gave up.
                Effect.filterOrFail(
                  (found) => found !== "missing",
                  () => failure("busy", "provider"),
                ),
                Effect.retry({ times: 90, schedule: Schedule.spaced("10 seconds") }),
                Effect.ignore,
                Effect.forkIn(scope),
              )
            : Effect.void;
        }),
      );
      if (found) return found;
      const sent = [...managed.values()].some((sandbox) => sandbox.mark === mark);
      return yield* sent ? none : failure("not_found", "storage");
    }),

    stop: Effect.fn("ComputeDrivers.stop")(function* (route, target) {
      yield* stored;
      yield* supported(route, "create");
      const sandbox = yield* own(route, target);
      yield* close(sandbox);
      yield* halt(sandbox);
    }),

    extend: Effect.fn("ComputeDrivers.extend")(function* (route, target, validUntilMs) {
      yield* stored;
      const driver = yield* supported(route, "create");
      const before = yield* own(route, target);
      if (validUntilMs <= before.expiresAtMs) return before.expiresAtMs;
      const isOpen = Effect.suspend(() =>
        ending.has(endingKey(before))
          ? Effect.fail(failure("budget_exceeded", "expired"))
          : Effect.void,
      );
      yield* isOpen;
      const refusal = (error: ComputeFailure) =>
        error.reason === "signed_out" ? error : failure("unavailable", "quota");
      const row = yield* find(before).pipe(Effect.mapError(refusal));
      if (!row || ENDED.has(row.status)) return yield* failure("not_found", "provider");
      const now = yield* Clock.currentTimeMillis;
      // Whatever became of the answer, T3 stops the sandbox at the time it has on record.
      if (driver.extend)
        yield* driver
          .extend(row, Math.floor((validUntilMs - now) / 1000))
          .pipe(
            Effect.mapError((error) => (error.code === "outcome_unknown" ? error : refusal(error))),
          );
      yield* isOpen;
      const endAt = (atMs: number) =>
        Effect.sync(() =>
          managed.set(before.targetId, endingAt(managed.get(before.targetId) ?? before, atMs)),
        );
      yield* endAt(validUntilMs);
      yield* save.pipe(
        Effect.tapError(() => endAt(before.expiresAtMs)),
        Effect.mapError(() => noStorage),
      );
      return validUntilMs;
    }, Effect.uninterruptible),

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
      added: yield* (yield* ComputeStore).adapters.all().pipe(
        Effect.map((rows) => rows.map((row) => row.value)),
        Effect.catch(() =>
          Effect.logError("The compute providers can't be read").pipe(Effect.as([])),
        ),
      ),
      worker: yield* workerBundle,
      node: yield* makeNodeCopy,
    });
  }),
) satisfies Layer.Layer<ComputeDrivers, never, unknown>;
