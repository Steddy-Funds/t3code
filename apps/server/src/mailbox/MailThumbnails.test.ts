// oxlint-disable effecttsgo/node-builtin-import -- test builds real image fixtures with sharp.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { MailFileHash, MailFileName, MailId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type Sharp from "sharp";

import * as AssetAccess from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as MailArrivals from "./MailArrivals.ts";
import {
  envelopeOf,
  key,
  layerMachine,
  mailId,
  overLink,
  setTime,
  untilMailIs,
} from "./Mailbox.testkit.ts";
import * as Mailbox from "./Mailbox.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailPush from "./MailPush.ts";
import * as MailScreener from "./MailScreener.ts";
import * as MailStore from "./MailStore.ts";
import * as MailThumbnails from "./MailThumbnails.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxStore from "./OutboxStore.ts";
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
      raw: { width, height: height * 2, channels: 4 },
    })
      .webp({ pageHeight: height, delay: [100, 100], loop: 0 })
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

const makeTestLayer = (
  thumbnailsLayer: Layer.Layer<
    MailThumbnails.MailThumbnails,
    never,
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
  >,
) => {
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-thumbnails-test-" });
  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCryptoLayer.layer,
    NodeHttpPlatform.layer,
    configLayer,
    ServerSettings.layerTest(),
    WorkspacePaths.layer,
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: () => Effect.succeed(null),
    }),
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(T3ProjectFileLoader.layer),
    ),
    NativeAppIconResolver.layer.pipe(Layer.provide(configLayer)),
    AssetSigner.layer.pipe(
      Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(configLayer))),
    ),
    WorkspacePreviewRevisions.layer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)));

  return Layer.mergeAll(
    MailFiles.layer,
    thumbnailsLayer,
  ).pipe(
    Layer.provideMerge(thumbnailsLayer),
    Layer.provideMerge(baseLayer),
  );
};

describe("thumbnailDimensions", () => {
  it("keeps desktop and phone aspect ratios sharp at retina tile sizes without enlarging", () => {
    expect(thumbnailDimensions(2560, 1600)).toEqual({ width: 768, height: 480 });
    expect(thumbnailDimensions(1170, 2532)).toEqual({ width: 480, height: 1039 });
    expect(thumbnailDimensions(390, 844)).toEqual({ width: 390, height: 844 });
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
    avif.set([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31]);
    expect(MailThumbnails.isSupportedMailImageHeader(avif)).toBe(true);
    expect(
      MailThumbnails.isSupportedMailImageHeader(new TextEncoder().encode("<svg></svg>")),
    ).toBe(false);
    expect(
      MailThumbnails.isSupportedMailImageHeader(new TextEncoder().encode("%PDF-1.7")),
    ).toBe(false);
  });
});

describe("MailThumbnails", () => {
  it.effect("creates one sharp WebP copy beside the original, once, including EXIF rotation and animated first frame", () =>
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
        [thumbnails.ensure(desktopPath, "image/png"), thumbnails.ensure(desktopPath, "image/png")],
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
      expect(rotatedMeta.height).toBe(960);

      const animatedWebp = yield* makeAnimatedWebp(800, 600);
      const animatedPath = path.join(filesDir, sha256Of(animatedWebp));
      yield* fileSystem.writeFile(animatedPath, animatedWebp);
      const animatedThumb = yield* thumbnails.ensure(animatedPath, "image/webp");
      expect(animatedThumb).not.toBeNull();
      const animatedMeta = yield* Effect.promise(() => sharp(animatedThumb!).metadata());
      expect(animatedMeta.format).toBe("webp");
      expect(animatedMeta.pages ?? 1).toBe(1);
      expect(animatedMeta.width).toBe(640);
      expect(animatedMeta.height).toBe(480);
    }).pipe(Effect.provide(makeTestLayer(MailThumbnails.layer))),
  );

  it.effect("never blocks MailFiles.adopt, encodes each file once, and sweeps files already on disk", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-mail-thumbnails-bg-",
      });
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
        const source = path.join(stateDir, "incoming.png");
        yield* fileSystem.writeFile(source, adoptedPng);

        const encoder: MailThumbnails.MailThumbnailEncoderFn = (inputPath, outputPath) =>
          Effect.gen(function* () {
            calls.push(inputPath);
            yield* Deferred.await(gate);
            yield* fileSystem.writeFileString(outputPath, "RIFF....WEBP");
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
          yield* files.adopt(adoptedHash, source);
          expect(yield* fileSystem.exists(thumbnails.pathOf(files.pathOf(adoptedHash)))).toBe(
            false,
          );

          yield* Deferred.succeed(gate, undefined);
          yield* Deferred.await(finished);

          const existingThumb = yield* thumbnails.ensure(path.join(filesDir, existingHash));
          const adoptedThumb = yield* thumbnails.ensure(files.pathOf(adoptedHash));
          expect(existingThumb).toBe(MailThumbnails.thumbnailPathOf(path.join(filesDir, existingHash)));
          expect(adoptedThumb).toBe(MailThumbnails.thumbnailPathOf(files.pathOf(adoptedHash)));
          expect(calls.filter((entry) => entry.endsWith(existingHash))).toHaveLength(1);
          expect(calls.filter((entry) => entry.endsWith(adoptedHash))).toHaveLength(1);
          expect(calls.some((entry) => entry.endsWith(".part"))).toBe(false);
        }).pipe(Effect.provide(runtimeLayer));
      }).pipe(Effect.provide(configLayer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
  );

  it.effect("skips SVG, non-images, pixel bombs, and corrupt files without failing and falls back to original", () =>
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

      const thumbnails = yield* MailThumbnails.MailThumbnails.pipe(
        Effect.provide(MailThumbnails.layerWithEncoder(encoder)),
      );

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
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCryptoLayer.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-thumbnails-reject-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
  );

  it.effect("starts cleanly, delivers mail, and serves originals when sharp cannot load", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const png = yield* makePng(1200, 800);
      const sha256 = sha256Of(png);

      const standInWriter = Layer.succeed(MailWriter.MailWriter, {
        write: () => Effect.succeed(null),
      });
      const unavailableThumbnails = MailThumbnails.layerWithOptions({
        sharpModule: "__missing_sharp_for_test__",
      });

      const layerMailbox = Layer.mergeAll(Mailbox.layer, MailArrivals.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(MailStore.layer, MailFiles.layer, OutboxStore.layer)),
        Layer.provideMerge(
          Layer.mergeAll(standInWriter, MailScreener.layer, MailPush.layer, unavailableThumbnails),
        ),
      );

      yield* Effect.gen(function* () {
        yield* setTime("10:00:00");
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const source = path.join(stateDir, "shot.png");
        yield* fileSystem.writeFile(source, png);

        const assetSupportLayer = Layer.mergeAll(
          NodeHttpPlatform.layer,
          WorkspacePaths.layer,
          Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          ProjectFaviconResolver.layer.pipe(
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(T3ProjectFileLoader.layer),
          ),
          NativeAppIconResolver.layer,
          AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
          WorkspacePreviewRevisions.layer,
        );

        yield* Effect.gen(function* () {
          const mailbox = yield* Mailbox.Mailbox;
          const arrivals = yield* MailArrivals.MailArrivals;
          yield* arrivals.deliver({
            envelope: envelopeOf(mailId, {}, [
              {
                sha256,
                bytes: png.byteLength,
                name: MailFileName.make("shot.png"),
                mimeType: "image/png",
              },
            ]),
            key,
            arrivedOver: overLink,
          });
          yield* arrivals.adoptFile({ mailId, key, sha256, path: source });
          yield* untilMailIs(mailbox, "open");

          const mailFile = yield* mailbox.file({ mailId, sha256 });
          const issued = yield* AssetAccess.issueAssetUrl({
            resource: { _tag: "mail-file", mailId, sha256, variant: "thumbnail" },
            mailFile,
          });
          const [, , , token = "", name = ""] = issued.relativeUrl.split("/");
          const resolved = yield* AssetAccess.resolveAsset(token, name);
          expect(resolved).toMatchObject({
            kind: "file",
            path: mailFile.path,
            mimeType: "image/png",
            download: false,
          });
        }).pipe(Effect.provide(Layer.mergeAll(layerMailbox, assetSupportLayer)));
      }).pipe(Effect.provide(layerMachine));
    }),
  );

  it.effect("serves thumbnails and originals through the same mail-file asset contract", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const filesDir = path.join(stateDir, "mailbox", "files");
      yield* fileSystem.makeDirectory(filesDir, { recursive: true });

      const png = yield* makePng(1200, 800);
      const sha256 = sha256Of(png);
      const filePath = path.join(filesDir, sha256);
      yield* fileSystem.writeFile(filePath, png);

      const id = MailId.make("00000000-0000-4000-8000-000000000042");
      const mailFile = { path: filePath, fileName: "shot.png", mimeType: "image/png" };

      const thumbUrl = yield* AssetAccess.issueAssetUrl({
        resource: { _tag: "mail-file", mailId: id, sha256, variant: "thumbnail" },
        mailFile,
      });
      const originalUrl = yield* AssetAccess.issueAssetUrl({
        resource: { _tag: "mail-file", mailId: id, sha256 },
        mailFile,
      });
      const downloadUrl = yield* AssetAccess.issueAssetUrl({
        resource: {
          _tag: "mail-file",
          mailId: id,
          sha256,
          disposition: "attachment",
          variant: "thumbnail",
        },
        mailFile,
      });

      const resolve = (relativeUrl: string) => {
        const [, , , token = "", name = ""] = relativeUrl.split("/");
        return AssetAccess.resolveAsset(token, name);
      };

      const thumbAsset = yield* resolve(thumbUrl.relativeUrl);
      expect(thumbAsset).toMatchObject({
        kind: "file",
        path: MailThumbnails.thumbnailPathOf(filePath),
        mimeType: "image/webp",
        download: false,
      });

      const originalAsset = yield* resolve(originalUrl.relativeUrl);
      expect(originalAsset).toMatchObject({
        kind: "file",
        path: filePath,
        mimeType: "image/png",
        download: false,
      });

      const downloadAsset = yield* resolve(downloadUrl.relativeUrl);
      expect(downloadAsset).toMatchObject({
        kind: "file",
        path: filePath,
        mimeType: "image/png",
        download: true,
      });

      yield* fileSystem.remove(filePath);
      expect(yield* resolve(thumbUrl.relativeUrl)).toBeNull();
    }).pipe(Effect.provide(makeTestLayer(MailThumbnails.layer))),
  );
});
