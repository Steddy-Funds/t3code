// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the isolated thumbnail worker process is an external runtime boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { IMAGE_DIMENSIONS_HEADER_BYTES, readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import {
  MAIL_THUMBNAIL_MAX_DIMENSION,
  MAIL_THUMBNAIL_MAX_INPUT_PIXELS,
  type MailThumbnailWorkerReply,
  type MailThumbnailWorkerRequest,
  type MailThumbnailWorkerStatus,
} from "./mailThumbnailWorker.ts";

export const MAIL_THUMBNAIL_SUFFIX = ".thumb.webp";
export const MAIL_THUMBNAIL_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAGIC_HEADER_BYTES = 4_096;
const REJECTED_CACHE_LIMIT = 4_096;
const DEFAULT_JOB_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15_000;
const WORKER_MAX_OLD_SPACE_MB = 256;
const MAIL_FILE_HASH_PATTERN = /^[0-9a-f]{64}$/;

export type MailThumbnailEncodeOutcome = MailThumbnailWorkerStatus;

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
    readonly enqueue: (filePath: string, mimeType?: string) => Effect.Effect<void>;
  }
>()("t3/mailbox/MailThumbnails") {}

const normalizeMimeType = (mimeType: string | undefined) =>
  mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

const isAvifHeader = (bytes: Uint8Array): boolean => {
  if (bytes.length < 16) return false;
  if (
    bytes[4] !== 0x66 ||
    bytes[5] !== 0x74 ||
    bytes[6] !== 0x79 ||
    bytes[7] !== 0x70
  ) {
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
  filePath: string,
  bytesToRead: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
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

interface ActiveJob {
  readonly id: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (outcome: MailThumbnailEncodeOutcome) => void;
}

interface RunningWorker {
  readonly process: NodeChildProcess.ChildProcess;
  active: ActiveJob | undefined;
}

const makeWorkerEncoder = Effect.fn("MailThumbnails.makeWorkerEncoder")(function* (options?: {
  readonly sharpModule?: string;
  readonly jobTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}) {
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const environment = yield* HostProcess.Environment;
  const jobTimeoutMs = options?.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const lock = yield* Semaphore.make(1);

  let worker: RunningWorker | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let cannotStart = false;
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
    idleTimer = setTimeout(stopIdleWorker, idleTimeoutMs);
    idleTimer.unref();
  };

  const killWorker = (target: RunningWorker, outcome: MailThumbnailEncodeOutcome) => {
    if (worker === target) {
      worker = undefined;
      clearIdleTimer();
    }
    const pending = target.active;
    target.active = undefined;
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pending.resolve(outcome);
    }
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
          ...(options?.sharpModule !== undefined
            ? { T3_MAIL_THUMBNAIL_SHARP_MODULE: options.sharpModule }
            : {}),
        },
      },
    );
    const running: RunningWorker = { process: child, active: undefined };
    const settleOnExit = (outcome: MailThumbnailEncodeOutcome) => {
      if (worker === running) {
        worker = undefined;
        clearIdleTimer();
      }
      const pending = running.active;
      running.active = undefined;
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        pending.resolve(outcome);
      }
    };
    child.on("error", () => {
      cannotStart = child.pid === undefined;
      settleOnExit(cannotStart ? "unavailable" : "rejected");
    });
    child.on("exit", (code) => {
      settleOnExit(code === 3 ? "unavailable" : "rejected");
    });
    child.stdin?.on("error", () => {});
    if (child.stdout !== null) {
      NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
        let reply: MailThumbnailWorkerReply;
        try {
          reply = JSON.parse(line) as MailThumbnailWorkerReply;
        } catch {
          return;
        }
        const pending = running.active;
        if (pending === undefined || pending.id !== reply.id) return;
        running.active = undefined;
        clearTimeout(pending.timer);
        pending.resolve(reply.status);
        if (worker === running) scheduleIdleShutdown();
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
        killWorker(current, "rejected");
      }
    }),
  );

  const encode: MailThumbnailEncoderFn = (inputPath, outputPath) =>
    lock.withPermits(1)(
      Effect.promise<MailThumbnailEncodeOutcome>(() => {
        if (cannotStart) return Promise.resolve("unavailable");
        return new Promise<MailThumbnailEncodeOutcome>((resolve) => {
          clearIdleTimer();
          const current = (worker ??= startWorker());
          const id = nextId++;
          const timer = setTimeout(() => {
            killWorker(current, "rejected");
          }, jobTimeoutMs);
          timer.unref();
          current.active = { id, timer, resolve };
          const request: MailThumbnailWorkerRequest = { id, inputPath, outputPath };
          const wrote = current.process.stdin?.write(`${JSON.stringify(request)}\n`) ?? false;
          if (!wrote && current.process.stdin?.destroyed) {
            killWorker(current, "rejected");
          }
        });
      }),
    );

  return encode;
});

const makeWithEncoder = Effect.fn("MailThumbnails.makeWithEncoder")(function* (
  encode: MailThumbnailEncoderFn,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filesDir = path.join(stateDir, "mailbox", "files");
  const rejected = new Set<string>();
  const queued = new Set<string>();
  const queue = yield* Queue.unbounded<string>();
  let encoderUnavailable = false;
  let attempt = 0;

  const rememberRejected = (filePath: string) => {
    if (rejected.size >= REJECTED_CACHE_LIMIT) {
      const oldest = rejected.values().next().value;
      if (oldest !== undefined) rejected.delete(oldest);
    }
    rejected.add(filePath);
  };

  const inspectSource = Effect.fn("MailThumbnails.inspectSource")(function* (
    filePath: string,
    mimeType?: string,
  ): Effect.fn.Return<"eligible" | "missing" | "rejected"> {
    if (normalizeMimeType(mimeType) === "image/svg+xml") return "rejected";
    const info = yield* fileSystem
      .stat(filePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (info === null || info.type !== "File") return "missing";
    const size = Number(info.size);
    if (size <= 0 || size > MAIL_THUMBNAIL_MAX_SOURCE_BYTES) return "rejected";
    const header = yield* readPrefixBytes(filePath, Math.min(size, MAGIC_HEADER_BYTES)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (header === null || !isSupportedMailImageHeader(header)) return "rejected";
    let dimensions = readImageDimensions(header);
    if (
      dimensions === null &&
      imageMimeTypeFromBytes(header) === "image/jpeg" &&
      size > MAGIC_HEADER_BYTES
    ) {
      const extended = yield* readPrefixBytes(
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

  const build = Effect.fn("MailThumbnails.build")(function* (filePath: string) {
    const thumbPath = thumbnailPathOf(filePath);
    if (yield* fileSystem.exists(thumbPath).pipe(Effect.orElseSucceed(() => false))) {
      return thumbPath;
    }
    if (encoderUnavailable || rejected.has(filePath)) return null;
    const status = yield* inspectSource(filePath);
    if (status === "missing") return null;
    if (status === "rejected") {
      rememberRejected(filePath);
      return null;
    }
    const pending = `${filePath}.thumb.${attempt++}.part`;
    const outcome = yield* encode(filePath, pending).pipe(
      Effect.catchDefect(() => Effect.succeed<MailThumbnailEncodeOutcome>("rejected")),
    );
    if (outcome === "unavailable") {
      if (!encoderUnavailable) {
        encoderUnavailable = true;
        yield* Effect.logWarning(
          "Mail thumbnail encoder is unavailable; serving original images.",
        );
      }
      yield* fileSystem.remove(pending, { force: true }).pipe(Effect.ignore);
      return null;
    }
    if (outcome !== "ok") {
      rememberRejected(filePath);
      yield* fileSystem.remove(pending, { force: true }).pipe(Effect.ignore);
      return null;
    }
    const written = yield* fileSystem
      .stat(pending)
      .pipe(
        Effect.map((info) => info.type === "File" && Number(info.size) > 0),
        Effect.orElseSucceed(() => false),
      );
    if (!written) {
      rememberRejected(filePath);
      yield* fileSystem.remove(pending, { force: true }).pipe(Effect.ignore);
      return null;
    }
    const published = yield* fileSystem.rename(pending, thumbPath).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
      Effect.ensuring(fileSystem.remove(pending, { force: true }).pipe(Effect.ignore)),
      Effect.uninterruptible,
    );
    if (!published) {
      return (yield* fileSystem.exists(thumbPath).pipe(Effect.orElseSucceed(() => false)))
        ? thumbPath
        : null;
    }
    return thumbPath;
  });

  const inFlight = yield* Cache.make({
    capacity: Infinity,
    timeToLive: 0,
    lookup: build,
  });

  const ensure: MailThumbnails["Service"]["ensure"] = Effect.fn("MailThumbnails.ensure")(function* (
    filePath: string,
    mimeType?: string,
  ) {
    if (normalizeMimeType(mimeType) === "image/svg+xml") return null;
    const thumbPath = thumbnailPathOf(filePath);
    if (yield* fileSystem.exists(thumbPath).pipe(Effect.orElseSucceed(() => false))) {
      return thumbPath;
    }
    if (encoderUnavailable || rejected.has(filePath)) return null;
    return yield* Cache.get(inFlight, filePath);
  });

  const enqueue: MailThumbnails["Service"]["enqueue"] = Effect.fn("MailThumbnails.enqueue")(
    function* (filePath: string, mimeType?: string) {
      if (
        encoderUnavailable ||
        rejected.has(filePath) ||
        queued.has(filePath) ||
        normalizeMimeType(mimeType) === "image/svg+xml"
      ) {
        return;
      }
      queued.add(filePath);
      yield* Queue.offer(queue, filePath);
    },
  );

  const sweepExisting = Effect.gen(function* () {
    const entries = yield* fileSystem
      .readDirectory(filesDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of entries) {
      if (!MAIL_FILE_HASH_PATTERN.test(name)) continue;
      const filePath = path.join(filesDir, name);
      if (
        yield* fileSystem.exists(thumbnailPathOf(filePath)).pipe(Effect.orElseSucceed(() => false))
      ) {
        continue;
      }
      yield* enqueue(filePath);
    }
  });

  yield* forkParked(
    Effect.gen(function* () {
      yield* sweepExisting;
      while (true) {
        const nextPath = yield* Queue.take(queue);
        yield* ensure(nextPath).pipe(
          Effect.ignoreCause,
          Effect.ensuring(Effect.sync(() => queued.delete(nextPath))),
        );
      }
    }),
  );

  return MailThumbnails.of({
    pathOf: thumbnailPathOf,
    ensure,
    enqueue,
  });
});

export const layer = Layer.effect(
  MailThumbnails,
  Effect.flatMap(makeWorkerEncoder(), makeWithEncoder),
);

export const layerWithOptions = (options: {
  readonly sharpModule?: string;
  readonly jobTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}) => Layer.effect(MailThumbnails, Effect.flatMap(makeWorkerEncoder(options), makeWithEncoder));

export const layerWithEncoder = (encode: MailThumbnailEncoderFn) =>
  Layer.effect(MailThumbnails, makeWithEncoder(encode));
