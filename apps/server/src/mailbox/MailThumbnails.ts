// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the isolated thumbnail worker process is an external runtime boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import {
  MAIL_THUMBNAIL_MAX_DIMENSION,
  MAIL_THUMBNAIL_MAX_INPUT_PIXELS,
  type MailThumbnailWorkerMessage,
  type MailThumbnailWorkerRequest,
  type MailThumbnailWorkerStatus,
} from "./mailThumbnailWorker.ts";

const MAIL_THUMBNAIL_SUFFIX = ".thumb.webp";
const MAIL_THUMBNAIL_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAGIC_HEADER_BYTES = 4_096;
const REJECTED_CACHE_LIMIT = 4_096;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_JOB_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_WAIT_MS = 2_000;
const DEFAULT_SPAWN_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_RESIDENT_BYTES = 512 * 1024 * 1024;
const WORKER_MAX_OLD_SPACE_MB = 256;
const KEPT_FREE_BYTES = 10 * 1024 ** 3;
const MAIL_FILE_HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAIL_THUMBNAIL_PART_PATTERN = /^[0-9a-f]{64}\.thumb\.\d+\.part$/;

export type MailThumbnailEncodeOutcome = MailThumbnailWorkerStatus | "retryable" | "spawn_error";

export type MailThumbnailRequestResult =
  | { readonly status: "ready"; readonly path: string }
  | { readonly status: "pending" }
  | { readonly status: "unavailable" };

export type MailThumbnailEncoderFn = (
  inputPath: string,
  outputPath: string,
) => Effect.Effect<MailThumbnailEncodeOutcome>;

export const thumbnailPathOf = (filePath: string) => `${filePath}${MAIL_THUMBNAIL_SUFFIX}`;

export class MailThumbnails extends Context.Service<
  MailThumbnails,
  {
    readonly pathOf: (filePath: string) => string;
    readonly ensure: (filePath: string, mimeType?: string) => Effect.Effect<string | null>;
    readonly request: (
      filePath: string,
      mimeType?: string,
    ) => Effect.Effect<MailThumbnailRequestResult>;
    readonly enqueue: (filePath: string, mimeType?: string) => Effect.Effect<void>;
  }
>()("t3/mailbox/MailThumbnails") {}

const normalizeMimeType = (mimeType: string | undefined) =>
  mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

const isAvifHeader = (bytes: Uint8Array): boolean => {
  if (bytes.length < 16) return false;
  if (bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) {
    return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declaredSize = view.getUint32(0);
  const boxEnd =
    declaredSize >= 16 ? Math.min(bytes.length, declaredSize) : Math.min(bytes.length, 64);
  const matchesBrand = (offset: number) =>
    offset + 4 <= boxEnd &&
    bytes[offset] === 0x61 &&
    bytes[offset + 1] === 0x76 &&
    bytes[offset + 2] === 0x69 &&
    (bytes[offset + 3] === 0x66 || bytes[offset + 3] === 0x73);
  if (matchesBrand(8)) return true;
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (matchesBrand(offset)) return true;
  }
  return false;
};

export const isSupportedMailImageHeader = (bytes: Uint8Array): boolean =>
  imageMimeTypeFromBytes(bytes) !== null || isAvifHeader(bytes);

const readPrefixBytes = Effect.fn("MailThumbnails.readPrefixBytes")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  bytesToRead: number,
) {
  const chunks = yield* Stream.runCollect(fileSystem.stream(filePath, { bytesToRead }));
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

type ReadyOutcome = "ready" | "unavailable" | "spawn_error";

interface ActiveJob {
  readonly id: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (outcome: MailThumbnailEncodeOutcome) => void;
}

interface RunningWorker {
  readonly process: NodeChildProcess.ChildProcess;
  readonly ready: Promise<ReadyOutcome>;
  readySettled: boolean;
  readonly resolveReady: (outcome: ReadyOutcome) => void;
  startupTimer: ReturnType<typeof setTimeout> | undefined;
  active: ActiveJob | undefined;
}

export interface MailThumbnailsOptions {
  readonly maxResidentBytes?: number;
  readonly jobTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly requestWaitMs?: number;
  readonly spawnRetryDelayMs?: number;
}

type QueuePriority = "high" | "normal" | "sweep";

const PRIORITY_RANK: Record<QueuePriority, number> = {
  sweep: 0,
  normal: 1,
  high: 2,
};

const makeWorkerEncoder = Effect.fn("MailThumbnails.makeWorkerEncoder")(function* (
  options: Pick<MailThumbnailsOptions, "maxResidentBytes" | "jobTimeoutMs" | "startupTimeoutMs">,
) {
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const environment = yield* HostProcess.Environment;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const maxResidentBytes = options.maxResidentBytes ?? DEFAULT_MAX_RESIDENT_BYTES;
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const lock = yield* Semaphore.make(1);

  let worker: RunningWorker | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const stopIdleWorker = () => {
    idleTimer = undefined;
    const idle = worker;
    if (idle === undefined || idle.active !== undefined) return;
    worker = undefined;
    idle.process.stdin?.end();
  };

  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    idleTimer = setTimeout(stopIdleWorker, DEFAULT_IDLE_TIMEOUT_MS);
    idleTimer.unref();
  };

  const settleWorker = (
    target: RunningWorker,
    readyOutcome: ReadyOutcome,
    jobOutcome: MailThumbnailEncodeOutcome,
  ) => {
    if (worker === target) {
      worker = undefined;
      clearIdleTimer();
    }
    target.resolveReady(readyOutcome);
    const pending = target.active;
    target.active = undefined;
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pending.resolve(jobOutcome);
    }
  };

  const killWorker = (
    target: RunningWorker,
    readyOutcome: ReadyOutcome,
    jobOutcome: MailThumbnailEncodeOutcome,
  ) => {
    settleWorker(target, readyOutcome, jobOutcome);
    target.process.kill("SIGKILL");
  };

  const startWorker = (): RunningWorker => {
    const existingNodeOptions = environment.NODE_OPTIONS?.trim() ?? "";
    const nodeOptions =
      existingNodeOptions.length > 0
        ? `${existingNodeOptions} --max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}`
        : `--max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}`;
    const child = NodeChildProcess.spawn(
      executable,
      [...(isExecutable ? [] : [entry]), "__mail-thumbnail"],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env: {
          ...environment,
          ELECTRON_RUN_AS_NODE: "1",
          NODE_OPTIONS: nodeOptions,
        },
      },
    );
    let resolveReadyFn!: (outcome: ReadyOutcome) => void;
    const ready = new Promise<ReadyOutcome>((resolve) => {
      resolveReadyFn = resolve;
    });
    const running: RunningWorker = {
      process: child,
      ready,
      readySettled: false,
      resolveReady: (outcome) => {
        if (running.readySettled) return;
        running.readySettled = true;
        if (running.startupTimer !== undefined) {
          clearTimeout(running.startupTimer);
          running.startupTimer = undefined;
        }
        resolveReadyFn(outcome);
      },
      startupTimer: undefined,
      active: undefined,
    };
    running.startupTimer = setTimeout(() => {
      killWorker(running, "spawn_error", "spawn_error");
    }, startupTimeoutMs);
    running.startupTimer.unref();

    child.on("error", () => {
      settleWorker(running, "spawn_error", running.readySettled ? "retryable" : "spawn_error");
    });
    // Wait for close rather than exit so buffered stdout replies drain before jobs settle.
    child.on("close", (code) => {
      const readyOutcome: ReadyOutcome = code === 3 ? "unavailable" : "spawn_error";
      const jobOutcome: MailThumbnailEncodeOutcome =
        code === 3 ? "unavailable" : running.readySettled ? "retryable" : "spawn_error";
      settleWorker(running, readyOutcome, jobOutcome);
    });
    child.stdin?.on("error", () => {});
    if (child.stdout !== null) {
      NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
        let message: MailThumbnailWorkerMessage;
        try {
          message = JSON.parse(line) as MailThumbnailWorkerMessage;
        } catch {
          return;
        }
        if ("ready" in message && message.ready === true) {
          running.resolveReady("ready");
          return;
        }
        if (!("id" in message)) return;
        const pending = running.active;
        if (pending === undefined || pending.id !== message.id) return;
        running.active = undefined;
        clearTimeout(pending.timer);
        if (message.retiring === true) {
          if (worker === running) {
            worker = undefined;
            clearIdleTimer();
          }
          running.process.stdin?.end();
        } else if (worker === running) {
          scheduleIdleShutdown();
        }
        pending.resolve(message.status);
      });
    }
    return running;
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      clearIdleTimer();
      const current = worker;
      worker = undefined;
      if (current !== undefined) {
        killWorker(current, "spawn_error", "retryable");
      }
    }),
  );

  const encode: MailThumbnailEncoderFn = (inputPath, outputPath) =>
    lock.withPermits(1)(
      Effect.promise<MailThumbnailEncodeOutcome>(async (signal) => {
        clearIdleTimer();
        const current = (worker ??= startWorker());
        const abortDuringStartup = () => {
          killWorker(current, "spawn_error", "retryable");
        };
        signal.addEventListener("abort", abortDuringStartup, { once: true });
        const readyStatus = await current.ready;
        signal.removeEventListener("abort", abortDuringStartup);
        if (signal.aborted) return "retryable";
        if (readyStatus !== "ready") return readyStatus;
        if (current.process.exitCode !== null || current.process.signalCode !== null) {
          if (worker === current) worker = undefined;
          return "retryable";
        }
        return await new Promise<MailThumbnailEncodeOutcome>((resolve) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            killWorker(current, "spawn_error", "retryable");
          }, jobTimeoutMs);
          timer.unref();
          const interrupted = () => killWorker(current, "spawn_error", "retryable");
          signal.addEventListener("abort", interrupted, { once: true });
          current.active = {
            id,
            timer,
            resolve: (result) => {
              signal.removeEventListener("abort", interrupted);
              resolve(result);
            },
          };
          const request: MailThumbnailWorkerRequest = {
            id,
            inputPath,
            outputPath,
            maxResidentBytes,
          };
          const wrote = current.process.stdin?.write(`${JSON.stringify(request)}\n`) ?? false;
          if (!wrote && current.process.stdin?.destroyed) {
            killWorker(current, "spawn_error", "retryable");
          }
        });
      }),
    );

  return encode;
});

const makeWithEncoder = Effect.fn("MailThumbnails.makeWithEncoder")(function* (
  encode: MailThumbnailEncoderFn,
  options: Pick<MailThumbnailsOptions, "requestWaitMs" | "spawnRetryDelayMs"> = {},
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readFreeDiskBytes = yield* FreeDiskBytes;
  const requestWaitMs = options.requestWaitMs ?? DEFAULT_REQUEST_WAIT_MS;
  const spawnRetryDelayMs = options.spawnRetryDelayMs ?? DEFAULT_SPAWN_RETRY_DELAY_MS;
  const filesDir = path.join(stateDir, "mailbox", "files");
  const rejected = new Set<string>();
  const highQueue: Array<string> = [];
  const normalQueue: Array<string> = [];
  const sweepQueue: Array<string> = [];
  const queuedPriority = new Map<string, QueuePriority>();
  const waiters = new Map<string, Deferred.Deferred<MailThumbnailRequestResult>>();
  const wakeSignal = yield* Queue.sliding<void>(1);
  let encoderUnavailable = false;
  let spawnBackoffUntil = 0;
  let activePath: string | null = null;
  let activePendingPath: string | null = null;
  let closed = false;
  let attempt = 0;

  const bucketFor = (priority: QueuePriority) =>
    priority === "high" ? highQueue : priority === "normal" ? normalQueue : sweepQueue;

  const dequeueNext = (): string | null => {
    for (const [priority, bucket] of [
      ["high", highQueue],
      ["normal", normalQueue],
      ["sweep", sweepQueue],
    ] as const) {
      while (bucket.length > 0) {
        const candidate = bucket.shift()!;
        if (queuedPriority.get(candidate) !== priority) continue;
        queuedPriority.delete(candidate);
        return candidate;
      }
    }
    return null;
  };

  const schedulePath = Effect.fn("MailThumbnails.schedulePath")(function* (
    filePath: string,
    priority: QueuePriority,
  ) {
    if (closed || activePath === filePath) return;
    const existing = queuedPriority.get(filePath);
    if (existing !== undefined && PRIORITY_RANK[existing] >= PRIORITY_RANK[priority]) return;
    queuedPriority.set(filePath, priority);
    bucketFor(priority).push(filePath);
    yield* Queue.offer(wakeSignal, undefined);
  });

  const rememberRejected = (filePath: string) => {
    if (rejected.size >= REJECTED_CACHE_LIMIT) {
      const oldest = rejected.values().next().value;
      if (oldest !== undefined) rejected.delete(oldest);
    }
    rejected.add(filePath);
  };

  const inspectSource = Effect.fn("MailThumbnails.inspectSource")(function* (
    filePath: string,
  ): Effect.fn.Return<"eligible" | "missing" | "rejected"> {
    const info = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
    if (info === null || info.type !== "File") return "missing";
    const size = Number(info.size);
    if (size <= 0 || size > MAIL_THUMBNAIL_MAX_SOURCE_BYTES) return "rejected";
    const header = yield* readPrefixBytes(
      fileSystem,
      filePath,
      Math.min(size, MAGIC_HEADER_BYTES),
    ).pipe(Effect.orElseSucceed(() => null));
    if (header === null || !isSupportedMailImageHeader(header)) return "rejected";
    let dimensions = readImageDimensions(header);
    if (
      dimensions === null &&
      imageMimeTypeFromBytes(header) === "image/jpeg" &&
      size > MAGIC_HEADER_BYTES
    ) {
      const extended = yield* readPrefixBytes(
        fileSystem,
        filePath,
        Math.min(size, IMAGE_DIMENSIONS_HEADER_BYTES),
      ).pipe(Effect.orElseSucceed(() => null));
      if (extended !== null) dimensions = readImageDimensions(extended);
    }
    if (
      dimensions !== null &&
      (dimensions.width > MAIL_THUMBNAIL_MAX_DIMENSION ||
        dimensions.height > MAIL_THUMBNAIL_MAX_DIMENSION ||
        dimensions.width * dimensions.height > MAIL_THUMBNAIL_MAX_INPUT_PIXELS)
    ) {
      return "rejected";
    }
    return "eligible";
  });

  const build = Effect.fn("MailThumbnails.build")(function* (
    filePath: string,
  ): Effect.fn.Return<MailThumbnailRequestResult> {
    const thumbPath = thumbnailPathOf(filePath);
    if (yield* fileSystem.exists(thumbPath).pipe(Effect.orElseSucceed(() => false))) {
      return { status: "ready", path: thumbPath };
    }
    if (encoderUnavailable || rejected.has(filePath)) return { status: "unavailable" };
    const now = yield* Clock.currentTimeMillis;
    if (now < spawnBackoffUntil) return { status: "pending" };
    const status = yield* inspectSource(filePath);
    if (status === "missing") return { status: "unavailable" };
    if (status === "rejected") {
      rememberRejected(filePath);
      return { status: "unavailable" };
    }
    const freeBytes = yield* readFreeDiskBytes(path.dirname(filePath)).pipe(
      Effect.orElseSucceed(() => Number.POSITIVE_INFINITY),
    );
    if (freeBytes < KEPT_FREE_BYTES) return { status: "pending" };

    for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
      const pending = `${filePath}.thumb.${attempt++}.part`;
      activePendingPath = pending;
      const outcome = yield* Effect.gen(function* () {
        const encoded = yield* encode(filePath, pending).pipe(
          Effect.catchDefect(() => Effect.succeed<MailThumbnailEncodeOutcome>("rejected")),
        );
        if (encoded !== "ok") return encoded;
        const written = yield* fileSystem.stat(pending).pipe(
          Effect.map((info) => info.type === "File" && Number(info.size) > 0),
          Effect.orElseSucceed(() => false),
        );
        if (!written) return "rejected" as const;
        const published = yield* fileSystem.rename(pending, thumbPath).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
          Effect.uninterruptible,
        );
        if (published) return "ok" as const;
        return (yield* fileSystem.exists(thumbPath).pipe(Effect.orElseSucceed(() => false)))
          ? ("ok" as const)
          : ("rejected" as const);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activePendingPath === pending) activePendingPath = null;
          }).pipe(Effect.andThen(fileSystem.remove(pending, { force: true }).pipe(Effect.ignore))),
        ),
      );
      if (outcome === "ok") return { status: "ready", path: thumbPath };
      if (outcome === "unavailable") {
        if (!encoderUnavailable) {
          encoderUnavailable = true;
          yield* Effect.logWarning(
            "Mail thumbnail encoder is unavailable; serving original images.",
          );
        }
        return { status: "unavailable" };
      }
      if (outcome === "spawn_error") {
        spawnBackoffUntil = (yield* Clock.currentTimeMillis) + spawnRetryDelayMs;
        return { status: "pending" };
      }
      if (outcome === "retryable" && tryIndex === 0) continue;
      rememberRejected(filePath);
      return { status: "unavailable" };
    }
    rememberRejected(filePath);
    return { status: "unavailable" };
  });

  const enqueueForWaiter = Effect.fn("MailThumbnails.enqueueForWaiter")(function* (
    filePath: string,
    mimeType?: string,
  ): Effect.fn.Return<
    | { readonly immediate: true; readonly result: MailThumbnailRequestResult }
    | { readonly immediate: false; readonly waiter: Deferred.Deferred<MailThumbnailRequestResult> }
  > {
    if (closed || normalizeMimeType(mimeType) === "image/svg+xml") {
      return { immediate: true, result: { status: "unavailable" } };
    }
    const thumbPath = thumbnailPathOf(filePath);
    if (yield* fileSystem.exists(thumbPath).pipe(Effect.orElseSucceed(() => false))) {
      return { immediate: true, result: { status: "ready", path: thumbPath } };
    }
    if (encoderUnavailable || rejected.has(filePath)) {
      return { immediate: true, result: { status: "unavailable" } };
    }
    const now = yield* Clock.currentTimeMillis;
    if (now < spawnBackoffUntil) {
      return { immediate: true, result: { status: "pending" } };
    }
    let waiter = waiters.get(filePath);
    if (waiter === undefined) {
      waiter = yield* Deferred.make<MailThumbnailRequestResult>();
      waiters.set(filePath, waiter);
    }
    yield* schedulePath(filePath, "high");
    return { immediate: false, waiter };
  });

  const request: MailThumbnails["Service"]["request"] = Effect.fn("MailThumbnails.request")(
    function* (filePath: string, mimeType?: string) {
      const queued = yield* enqueueForWaiter(filePath, mimeType);
      if (queued.immediate) return queued.result;
      const result = yield* Deferred.await(queued.waiter).pipe(
        Effect.timeoutOption(Duration.millis(requestWaitMs)),
      );
      return Option.isSome(result) ? result.value : ({ status: "pending" } as const);
    },
  );

  const ensure: MailThumbnails["Service"]["ensure"] = Effect.fn("MailThumbnails.ensure")(function* (
    filePath: string,
    mimeType?: string,
  ) {
    const queued = yield* enqueueForWaiter(filePath, mimeType);
    const result = queued.immediate ? queued.result : yield* Deferred.await(queued.waiter);
    return result.status === "ready" ? result.path : null;
  });

  const enqueue: MailThumbnails["Service"]["enqueue"] = Effect.fn("MailThumbnails.enqueue")(
    function* (filePath: string, mimeType?: string) {
      if (
        closed ||
        encoderUnavailable ||
        rejected.has(filePath) ||
        normalizeMimeType(mimeType) === "image/svg+xml"
      ) {
        return;
      }
      yield* schedulePath(filePath, "normal");
    },
  );

  const sweepExisting = Effect.gen(function* () {
    const entries = yield* fileSystem
      .readDirectory(filesDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const existingThumbs = new Set<string>();
    for (const name of entries) {
      if (name.endsWith(MAIL_THUMBNAIL_SUFFIX)) {
        existingThumbs.add(name);
      } else if (MAIL_THUMBNAIL_PART_PATTERN.test(name)) {
        const partPath = path.join(filesDir, name);
        if (partPath !== activePendingPath) {
          yield* fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore);
        }
      }
    }
    for (const name of entries) {
      if (!MAIL_FILE_HASH_PATTERN.test(name)) continue;
      if (existingThumbs.has(`${name}${MAIL_THUMBNAIL_SUFFIX}`)) continue;
      yield* schedulePath(path.join(filesDir, name), "sweep");
    }
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const pendingWaiters = [...waiters.values()];
      waiters.clear();
      yield* Effect.forEach(
        pendingWaiters,
        (waiter) => Deferred.succeed(waiter, { status: "unavailable" }),
        { discard: true },
      );
    }),
  );

  yield* forkParked(sweepExisting);

  yield* forkParked(
    Effect.gen(function* () {
      while (true) {
        const nextPath = dequeueNext();
        if (nextPath === null) {
          yield* Queue.take(wakeSignal);
          continue;
        }
        activePath = nextPath;
        let result: MailThumbnailRequestResult = { status: "unavailable" };
        yield* build(nextPath).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              result = outcome;
            }),
          ),
          Effect.ignoreCause,
          Effect.ensuring(
            Effect.gen(function* () {
              if (activePath === nextPath) activePath = null;
              const waiter = waiters.get(nextPath);
              if (waiter !== undefined) {
                waiters.delete(nextPath);
                yield* Deferred.succeed(waiter, result);
              }
            }),
          ),
        );
      }
    }),
  );

  return MailThumbnails.of({
    pathOf: thumbnailPathOf,
    ensure,
    request,
    enqueue,
  });
});

export const layerWithOptions = (options: MailThumbnailsOptions) =>
  Layer.effect(
    MailThumbnails,
    Effect.flatMap(makeWorkerEncoder(options), (encode) => makeWithEncoder(encode, options)),
  );

export const layer = layerWithOptions({});

export const layerWithEncoder = (
  encode: MailThumbnailEncoderFn,
  options?: Pick<MailThumbnailsOptions, "requestWaitMs" | "spawnRetryDelayMs">,
) => Layer.effect(MailThumbnails, makeWithEncoder(encode, options));
