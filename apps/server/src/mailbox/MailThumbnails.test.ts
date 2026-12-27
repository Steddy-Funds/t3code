// oxlint-disable effecttsgo/node-builtin-import -- test builds real image fixtures with sharp.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { MailFileHash } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type Sharp from "sharp";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailThumbnails from "./MailThumbnails.ts";
import { thumbnailDimensions } from "./mailThumbnailWorker.ts";

const sharp = NodeModule.createRequire(import.meta.url)("sharp") as typeof Sharp;

const sha256Of = (bytes: Uint8Array) =>
  MailFileHash.make(NodeCrypto.createHash("sha256").update(bytes).digest("hex"));

const makePng = (width: number, height: number) =>
  Effect.promise(() =>
    sharp({
      create: { width, height, channels: 4, background: { r: 42, g: 120, b: 210, alpha: 1 } },
    })
      .png()
      .toBuffer(),
  );

const makeAnimatedWebp = (width: number, height: number) =>
  Effect.promise(async () => {
    const frame1 = await sharp({
      create: { width, height, channels: 4, background: { r: 220, g: 50, b: 50, alpha: 1 } },
    })
      .raw()
      .toBuffer();
    const frame2 = await sharp({
      create: { width, height, channels: 4, background: { r: 50, g: 200, b: 80, alpha: 1 } },
    })
      .raw()
      .toBuffer();
    return sharp(Buffer.concat([frame1, frame2]), {
      raw: { width, height: height * 2, channels: 4, pageHeight: height },
    })
      .webp({ delay: [100, 100], loop: 0 })
      .toBuffer();
  });

const makePngHeaderWithDimensions = (width: number, height: number) => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

const plentifulDisk = Layer.succeed(FreeDiskBytes, () => Effect.succeed(100 * 1024 ** 3));

const testBase = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-thumbnails-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, plentifulDisk)),
);

describe("thumbnailDimensions", () => {
  it("centers phone screens in 8:5 tiles, preserving other shapes and never enlarging", () => {
    expect(thumbnailDimensions(2560, 1600)).toEqual({ width: 768, height: 480 });
    expect(thumbnailDimensions(1170, 2532)).toEqual({ width: 480, height: 300 });
    expect(thumbnailDimensions(390, 844)).toEqual({ width: 390, height: 244 });
    expect(thumbnailDimensions(500, 1201)).toEqual({ width: 480, height: 1153 });
    expect(thumbnailDimensions(500, 5000)).toEqual({ width: 144, height: 1440 });
    expect(thumbnailDimensions(0, 100)).toBeNull();
  });
});

describe("isSupportedMailImageHeader", () => {
  it("accepts raster image headers and rejects SVG, HTML, PDF, and plain text", () => {
    expect(MailThumbnails.isSupportedMailImageHeader(makePngHeaderWithDimensions(100, 100))).toBe(
      true,
    );
    const avif = new Uint8Array(20);
    avif.set([
      0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x6d, 0x69, 0x66,
      0x31,
    ]);
    expect(MailThumbnails.isSupportedMailImageHeader(avif)).toBe(true);
    expect(MailThumbnails.isSupportedMailImageHeader(new TextEncoder().encode("<svg></svg>"))).toBe(
      false,
    );
    expect(MailThumbnails.isSupportedMailImageHeader(new TextEncoder().encode("%PDF-1.7"))).toBe(
      false,
    );
  });
});

describe("MailThumbnails", () => {
  it.effect(
    "creates one sharp WebP copy beside the original, once, including EXIF rotation and animated first frame",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const filesDir = path.join(stateDir, "mailbox", "files");
        yield* fileSystem.makeDirectory(filesDir, { recursive: true });

        const desktopPng = yield* makePng(1600, 1000);
        const desktopHash = sha256Of(desktopPng);
        const desktopPath = path.join(filesDir, desktopHash);
        yield* fileSystem.writeFile(desktopPath, desktopPng);

        const thumbnails = yield* MailThumbnails.MailThumbnails;
        const [first, second] = yield* Effect.all(
          [
            thumbnails.ensure(desktopPath, "image/png"),
            thumbnails.ensure(desktopPath, "image/png"),
          ],
          { concurrency: "unbounded" },
        );
        expect(first).toBe(MailThumbnails.thumbnailPathOf(desktopPath));
        expect(second).toBe(first);

        const thumbMeta = yield* Effect.promise(() => sharp(first!).metadata());
        expect(thumbMeta.format).toBe("webp");
        expect(thumbMeta.width).toBe(768);
        expect(thumbMeta.height).toBe(480);

        const rotatedJpeg = yield* Effect.promise(() =>
          sharp({
            create: { width: 1200, height: 600, channels: 3, background: { r: 20, g: 160, b: 90 } },
          })
            .withMetadata({ orientation: 6 })
            .jpeg()
            .toBuffer(),
        );
        const rotatedPath = path.join(filesDir, sha256Of(rotatedJpeg));
        yield* fileSystem.writeFile(rotatedPath, rotatedJpeg);
        const rotatedThumb = yield* thumbnails.ensure(rotatedPath, "image/jpeg");
        expect(rotatedThumb).not.toBeNull();
        const rotatedMeta = yield* Effect.promise(() => sharp(rotatedThumb!).metadata());
        expect(rotatedMeta.width).toBe(480);
        expect(rotatedMeta.height).toBe(300);

        const animatedWebp = yield* makeAnimatedWebp(800, 600);
        expect((yield* Effect.promise(() => sharp(animatedWebp).metadata())).pages).toBe(2);
        const animatedPath = path.join(filesDir, sha256Of(animatedWebp));
        yield* fileSystem.writeFile(animatedPath, animatedWebp);
        const animatedThumb = yield* thumbnails.ensure(animatedPath, "image/webp");
        expect(animatedThumb).not.toBeNull();
        const animatedMeta = yield* Effect.promise(() => sharp(animatedThumb!).metadata());
        expect(animatedMeta.format).toBe("webp");
        expect(animatedMeta.pages ?? 1).toBe(1);
        expect(animatedMeta.width).toBe(640);
        expect(animatedMeta.height).toBe(480);
        const pixel = yield* Effect.promise(() =>
          sharp(animatedThumb!).resize(1, 1).raw().toBuffer(),
        );
        expect(pixel[0]).toBeGreaterThan(180);
        expect(pixel[1]).toBeLessThan(100);
      }).pipe(Effect.provide(MailThumbnails.layer.pipe(Layer.provideMerge(testBase)))),
  );

  it.effect(
    "never blocks MailFiles.adopt, encodes each file once, and sweeps files already on disk",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-mail-thumbnails-bg-",
        });
        const sweepStarted = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<string>();
        const calls: Array<string> = [];

        const existingPng = yield* makePng(600, 400);
        const existingHash = sha256Of(existingPng);
        const adoptedPng = yield* makePng(500, 500);
        const adoptedHash = sha256Of(adoptedPng);

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const filesDir = path.join(stateDir, "mailbox", "files");
          yield* fileSystem.makeDirectory(filesDir, { recursive: true });
          yield* fileSystem.writeFile(path.join(filesDir, existingHash), existingPng);
          yield* fileSystem.writeFile(path.join(filesDir, `${existingHash}.part`), existingPng);
          yield* fileSystem.writeFileString(
            path.join(filesDir, `${existingHash}.thumb.99.part`),
            "stale",
          );
          const source = path.join(stateDir, "incoming.png");
          yield* fileSystem.writeFile(source, adoptedPng);

          const encoder: MailThumbnails.MailThumbnailEncoderFn = (inputPath, outputPath) =>
            Effect.gen(function* () {
              calls.push(inputPath);
              if (inputPath.endsWith(existingHash))
                yield* Deferred.succeed(sweepStarted, undefined);
              yield* Deferred.await(gate);
              yield* fileSystem.writeFileString(outputPath, "RIFF....WEBP").pipe(Effect.orDie);
              if (inputPath.endsWith(adoptedHash)) {
                yield* Deferred.succeed(finished, outputPath);
              }
              return "ok" as const;
            });

          const runtimeLayer = MailFiles.layer.pipe(
            Layer.provideMerge(MailThumbnails.layerWithEncoder(encoder)),
          );

          yield* Effect.gen(function* () {
            const files = yield* MailFiles.MailFiles;
            const thumbnails = yield* MailThumbnails.MailThumbnails;
            yield* Deferred.await(sweepStarted);
            yield* files.adopt(adoptedHash, source);
            expect(yield* fileSystem.exists(thumbnails.pathOf(files.pathOf(adoptedHash)))).toBe(
              false,
            );

            yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(finished);

            const existingThumb = yield* thumbnails.ensure(path.join(filesDir, existingHash));
            const adoptedThumb = yield* thumbnails.ensure(files.pathOf(adoptedHash));
            expect(existingThumb).toBe(
              MailThumbnails.thumbnailPathOf(path.join(filesDir, existingHash)),
            );
            expect(adoptedThumb).toBe(MailThumbnails.thumbnailPathOf(files.pathOf(adoptedHash)));
            expect(calls.filter((entry) => entry.endsWith(existingHash))).toHaveLength(1);
            expect(calls.filter((entry) => entry.endsWith(adoptedHash))).toHaveLength(1);
            expect(calls.some((entry) => entry.endsWith(".part"))).toBe(false);
            expect(
              yield* fileSystem.exists(path.join(filesDir, `${existingHash}.thumb.99.part`)),
            ).toBe(false);
            expect(yield* fileSystem.exists(path.join(filesDir, `${existingHash}.part`))).toBe(
              true,
            );
          }).pipe(Effect.provide(runtimeLayer));
        }).pipe(Effect.provide(configLayer));
      }).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, plentifulDisk)),
      ),
  );

  it.effect(
    "skips SVG, non-images, pixel bombs, and corrupt files without failing and falls back to original",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const filesDir = path.join(stateDir, "mailbox", "files");
        yield* fileSystem.makeDirectory(filesDir, { recursive: true });
        const workerCalls: Array<string> = [];

        const encoder: MailThumbnails.MailThumbnailEncoderFn = (inputPath) =>
          Effect.sync(() => {
            workerCalls.push(inputPath);
            return "rejected" as const;
          });

        yield* Effect.gen(function* () {
          const thumbnails = yield* MailThumbnails.MailThumbnails;

          const svgPath = path.join(filesDir, sha256Of(new TextEncoder().encode("<svg/>")));
          yield* fileSystem.writeFileString(svgPath, "<svg><script>alert(1)</script></svg>");
          expect(yield* thumbnails.ensure(svgPath, "image/svg+xml")).toBeNull();

          const textPath = path.join(filesDir, sha256Of(new TextEncoder().encode("plain notes")));
          yield* fileSystem.writeFileString(textPath, "plain notes");
          expect(yield* thumbnails.ensure(textPath, "text/plain")).toBeNull();

          const bombBytes = makePngHeaderWithDimensions(20_000, 20_000);
          const bombPath = path.join(filesDir, sha256Of(bombBytes));
          yield* fileSystem.writeFile(bombPath, bombBytes);
          expect(yield* thumbnails.ensure(bombPath, "image/png")).toBeNull();

          expect(workerCalls).toEqual([]);

          const corruptBytes = new Uint8Array(64);
          corruptBytes.set(makePngHeaderWithDimensions(400, 300));
          const corruptPath = path.join(filesDir, sha256Of(corruptBytes));
          yield* fileSystem.writeFile(corruptPath, corruptBytes);
          expect(yield* thumbnails.ensure(corruptPath, "image/png")).toBeNull();
          expect(yield* thumbnails.ensure(corruptPath, "image/png")).toBeNull();
          expect(workerCalls).toEqual([corruptPath]);
          expect(yield* fileSystem.exists(MailThumbnails.thumbnailPathOf(corruptPath))).toBe(false);
        }).pipe(Effect.provide(MailThumbnails.layerWithEncoder(encoder)));
      }).pipe(Effect.provide(testBase)),
  );

  it.live(
    "puts grid requests ahead of the startup sweep and bounds how long a grid request waits",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-mail-thumbnails-priority-",
        });
        const firstStarted = yield* Deferred.make<string>();
        const gate = yield* Deferred.make<void>();
        const allDone = yield* Deferred.make<void>();
        const encodedOrder: Array<string> = [];

        const fixtures = yield* Effect.forEach([10, 20, 30], (width) =>
          makePng(width, 20).pipe(Effect.map((bytes) => ({ bytes, hash: sha256Of(bytes) }))),
        );

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const filesDir = path.join(stateDir, "mailbox", "files");
          yield* fileSystem.makeDirectory(filesDir, { recursive: true });
          for (const fixture of fixtures) {
            yield* fileSystem.writeFile(path.join(filesDir, fixture.hash), fixture.bytes);
          }

          const encoder: MailThumbnails.MailThumbnailEncoderFn = (inputPath, outputPath) =>
            Effect.gen(function* () {
              encodedOrder.push(inputPath);
              if (encodedOrder.length === 1) {
                yield* Deferred.succeed(firstStarted, inputPath);
                yield* Deferred.await(gate);
              }
              yield* fileSystem.writeFileString(outputPath, "RIFF....WEBP").pipe(Effect.orDie);
              if (encodedOrder.length === fixtures.length) {
                yield* Deferred.succeed(allDone, undefined);
              }
              return "ok" as const;
            });

          yield* Effect.gen(function* () {
            const thumbnails = yield* MailThumbnails.MailThumbnails;
            const startedPath = yield* Deferred.await(firstStarted);
            const dirOrder = (yield* fileSystem.readDirectory(filesDir)).map((name) =>
              path.join(filesDir, name),
            );
            const promotedPath = dirOrder.filter((candidate) => candidate !== startedPath).at(-1)!;

            expect(yield* thumbnails.request(promotedPath, "image/png")).toEqual({
              status: "pending",
            });

            yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(allDone);

            expect(encodedOrder[1]).toBe(promotedPath);
            expect(yield* thumbnails.request(promotedPath, "image/png")).toEqual({
              status: "ready",
              path: MailThumbnails.thumbnailPathOf(promotedPath),
            });
          }).pipe(Effect.provide(MailThumbnails.layerWithEncoder(encoder, { requestWaitMs: 50 })));
        }).pipe(Effect.provide(configLayer));
      }).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, plentifulDisk)),
      ),
  );

  it.effect(
    "answers before exiting on high resident memory and still encodes the next picture on a fresh worker",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const first = path.join(stateDir, "first.png");
        const second = path.join(stateDir, "second.png");
        yield* fs.writeFile(first, yield* makePng(24, 16));
        yield* fs.writeFile(second, yield* makePng(32, 20));
        const thumbnails = yield* MailThumbnails.MailThumbnails;
        expect(yield* thumbnails.ensure(first, "image/png")).toBe(thumbnails.pathOf(first));
        expect(yield* thumbnails.ensure(second, "image/png")).toBe(thumbnails.pathOf(second));
      }).pipe(
        Effect.provide(
          MailThumbnails.layerWithOptions({ maxResidentBytes: 1 }).pipe(
            Layer.provideMerge(testBase),
          ),
        ),
      ),
  );

  it.effect("keeps originals when a worker exceeds its time limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const source = path.join(stateDir, "photo.png");
      const bytes = yield* makePng(800, 600);
      yield* fs.writeFile(source, bytes);
      const thumbnails = yield* MailThumbnails.MailThumbnails;
      expect(yield* thumbnails.ensure(source)).toBeNull();
      expect(yield* fs.exists(thumbnails.pathOf(source))).toBe(false);
      expect(yield* fs.readFile(source)).toEqual(bytes);
    }).pipe(
      Effect.provide(
        MailThumbnails.layerWithOptions({ jobTimeoutMs: 1 }).pipe(Layer.provideMerge(testBase)),
      ),
    ),
  );

  it.effect("does not count worker startup into a picture's job timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const source = path.join(stateDir, "small.png");
      yield* fs.writeFile(source, yield* makePng(24, 16));

      const workerScript = path.join(stateDir, "slow-start-worker.mjs");
      yield* fs.writeFileString(
        workerScript,
        `#!${process.execPath}
import * as fs from "node:fs";
import * as readline from "node:readline";
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const req = JSON.parse(line);
    fs.writeFileSync(req.outputPath, "RIFF....WEBP");
    process.stdout.write(JSON.stringify({ id: req.id, status: "ok" }) + "\\n");
  });
}, 200);
`,
      );
      yield* fs.chmod(workerScript, 0o755);

      const thumbnailsLayer = MailThumbnails.layerWithOptions({
        startupTimeoutMs: 5_000,
        jobTimeoutMs: 100,
      }).pipe(
        Layer.provide(Layer.succeed(HostProcess.ExecutablePath, workerScript)),
        Layer.provide(Layer.succeed(HostProcess.IsExecutable, true)),
      );

      yield* Effect.gen(function* () {
        const thumbnails = yield* MailThumbnails.MailThumbnails;
        expect(yield* thumbnails.ensure(source, "image/png")).toBe(thumbnails.pathOf(source));
      }).pipe(Effect.provide(thumbnailsLayer));
    }).pipe(Effect.provide(testBase)),
  );

  it.effect(
    "retries once on a fresh worker after a retryable failure before remembering a rejection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const recoversPath = path.join(stateDir, "recovers.png");
        const failsTwicePath = path.join(stateDir, "fails-twice.png");
        yield* fs.writeFile(recoversPath, yield* makePng(40, 40));
        yield* fs.writeFile(failsTwicePath, yield* makePng(50, 50));

        const attempts = new Map<string, number>();
        const encoder: MailThumbnails.MailThumbnailEncoderFn = (inputPath, outputPath) =>
          Effect.gen(function* () {
            const count = (attempts.get(inputPath) ?? 0) + 1;
            attempts.set(inputPath, count);
            if (inputPath === recoversPath && count === 2) {
              yield* fs.writeFileString(outputPath, "RIFF....WEBP").pipe(Effect.orDie);
              return "ok" as const;
            }
            return "retryable" as const;
          });

        yield* Effect.gen(function* () {
          const thumbnails = yield* MailThumbnails.MailThumbnails;
          expect(yield* thumbnails.ensure(recoversPath, "image/png")).toBe(
            thumbnails.pathOf(recoversPath),
          );
          expect(attempts.get(recoversPath)).toBe(2);

          expect(yield* thumbnails.ensure(failsTwicePath, "image/png")).toBeNull();
          expect(attempts.get(failsTwicePath)).toBe(2);
          expect(yield* thumbnails.ensure(failsTwicePath, "image/png")).toBeNull();
          expect(attempts.get(failsTwicePath)).toBe(2);
        }).pipe(Effect.provide(MailThumbnails.layerWithEncoder(encoder)));
      }).pipe(Effect.provide(testBase)),
  );

  it.effect("cleans up temporary .part files when encoding is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const filesDir = path.join(stateDir, "mailbox", "files");
      yield* fs.makeDirectory(filesDir, { recursive: true });
      const png = yield* makePng(48, 48);
      const source = path.join(filesDir, sha256Of(png));
      yield* fs.writeFile(source, png);

      const partCreated = yield* Deferred.make<string>();
      const encoder: MailThumbnails.MailThumbnailEncoderFn = (_inputPath, outputPath) =>
        fs
          .writeFileString(outputPath, "partial")
          .pipe(
            Effect.orDie,
            Effect.andThen(Deferred.succeed(partCreated, outputPath)),
            Effect.andThen(Effect.never),
          );

      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(MailThumbnails.layerWithEncoder(encoder), scope);
      const pendingPath = yield* Deferred.await(partCreated);
      expect(yield* fs.exists(pendingPath)).toBe(true);
      yield* Scope.close(scope, Exit.void);
      expect(yield* fs.exists(pendingPath)).toBe(false);
    }).pipe(Effect.provide(testBase)),
  );

  it.effect("retries after a backoff when the worker temporarily fails to start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const source = path.join(stateDir, "transient.png");
      yield* fs.writeFile(source, yield* makePng(40, 30));

      let calls = 0;
      const encoder: MailThumbnails.MailThumbnailEncoderFn = (_inputPath, outputPath) =>
        Effect.gen(function* () {
          calls += 1;
          if (calls === 1) return "spawn_error" as const;
          yield* fs.writeFileString(outputPath, "RIFF....WEBP").pipe(Effect.orDie);
          return "ok" as const;
        });

      yield* Effect.gen(function* () {
        const thumbnails = yield* MailThumbnails.MailThumbnails;
        expect(yield* thumbnails.request(source, "image/png")).toEqual({ status: "pending" });
        expect(calls).toBe(1);
        expect(yield* thumbnails.request(source, "image/png")).toEqual({ status: "pending" });
        expect(calls).toBe(1);

        yield* TestClock.adjust("5 seconds");
        expect(yield* thumbnails.request(source, "image/png")).toEqual({
          status: "ready",
          path: thumbnails.pathOf(source),
        });
        expect(calls).toBe(2);
      }).pipe(
        Effect.provide(MailThumbnails.layerWithEncoder(encoder, { spawnRetryDelayMs: 5_000 })),
      );
    }).pipe(Effect.provide(testBase)),
  );

  it.effect(
    "skips writing thumbnails below the 10 GB free-space floor without marking pictures rejected",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const source = path.join(stateDir, "low-disk.png");
        yield* fs.writeFile(source, yield* makePng(40, 30));

        let freeBytes = 9 * 1024 ** 3;
        let calls = 0;
        const encoder: MailThumbnails.MailThumbnailEncoderFn = (_inputPath, outputPath) =>
          Effect.gen(function* () {
            calls += 1;
            yield* fs.writeFileString(outputPath, "RIFF....WEBP").pipe(Effect.orDie);
            return "ok" as const;
          });

        yield* Effect.gen(function* () {
          const thumbnails = yield* MailThumbnails.MailThumbnails;
          expect(yield* thumbnails.request(source, "image/png")).toEqual({ status: "pending" });
          expect(calls).toBe(0);
          expect(yield* fs.exists(thumbnails.pathOf(source))).toBe(false);

          freeBytes = 12 * 1024 ** 3;
          expect(yield* thumbnails.request(source, "image/png")).toEqual({
            status: "ready",
            path: thumbnails.pathOf(source),
          });
          expect(calls).toBe(1);
        }).pipe(
          Effect.provide(MailThumbnails.layerWithEncoder(encoder)),
          Effect.provideService(FreeDiskBytes, () => Effect.sync(() => freeBytes)),
        );
      }).pipe(Effect.provide(testBase)),
  );
});
