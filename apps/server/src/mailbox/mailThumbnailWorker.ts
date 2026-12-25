// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeReadline from "node:readline";
import type Sharp from "sharp";

export const MAIL_THUMBNAIL_SHORT_SIDE = 480;
export const MAIL_THUMBNAIL_LONG_SIDE = 1440;
export const MAIL_THUMBNAIL_MAX_DIMENSION = 16_384;
export const MAIL_THUMBNAIL_MAX_INPUT_PIXELS = 64_000_000;
const MAIL_THUMBNAIL_QUALITY = 80;
const MAIL_THUMBNAIL_EFFORT = 4;

const SUPPORTED_SHARP_FORMATS = new Set(["png", "jpeg", "webp", "gif", "avif"]);

export type MailThumbnailWorkerStatus = "ok" | "rejected" | "unavailable";

export interface MailThumbnailWorkerRequest {
  readonly id: number;
  readonly inputPath: string;
  readonly outputPath: string;
}

export interface MailThumbnailWorkerReply {
  readonly id: number;
  readonly status: MailThumbnailWorkerStatus;
}

export function thumbnailDimensions(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const shortSide = Math.min(width, height);
  const longSide = Math.max(width, height);
  const scale = Math.min(
    1,
    MAIL_THUMBNAIL_SHORT_SIDE / shortSide,
    MAIL_THUMBNAIL_LONG_SIDE / longSide,
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

type SharpFactory = typeof Sharp;

const loadedModules = new Map<string, SharpFactory | null>();

function loadSharp(moduleId: string): SharpFactory | null {
  const existing = loadedModules.get(moduleId);
  if (existing !== undefined) return existing;
  try {
    const required: unknown = NodeModule.createRequire(import.meta.url)(moduleId);
    const candidate =
      typeof required === "object" && required !== null && "default" in required
        ? (required as { readonly default: unknown }).default
        : required;
    if (typeof candidate !== "function") {
      loadedModules.set(moduleId, null);
      return null;
    }
    const factory = candidate as SharpFactory;
    factory.cache(false);
    factory.concurrency(1);
    loadedModules.set(moduleId, factory);
    return factory;
  } catch {
    loadedModules.set(moduleId, null);
    return null;
  }
}

export async function encodeMailThumbnail(
  inputPath: string,
  outputPath: string,
  moduleId = "sharp",
): Promise<MailThumbnailWorkerStatus> {
  const sharp = loadSharp(moduleId);
  if (sharp === null) return "unavailable";

  try {
    const inputOptions = {
      failOn: "error" as const,
      animated: false,
      pages: 1,
      limitInputPixels: MAIL_THUMBNAIL_MAX_INPUT_PIXELS,
    };
    const metadata = await sharp(inputPath, inputOptions).metadata();
    if (metadata.format === undefined || !SUPPORTED_SHARP_FORMATS.has(metadata.format)) {
      return "rejected";
    }
    const rawWidth = metadata.width ?? 0;
    const rawHeight = metadata.height ?? 0;
    if (
      rawWidth <= 0 ||
      rawHeight <= 0 ||
      rawWidth > MAIL_THUMBNAIL_MAX_DIMENSION ||
      rawHeight > MAIL_THUMBNAIL_MAX_DIMENSION ||
      rawWidth * rawHeight > MAIL_THUMBNAIL_MAX_INPUT_PIXELS
    ) {
      return "rejected";
    }
    const swapsAxes =
      metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
    const target = thumbnailDimensions(
      swapsAxes ? rawHeight : rawWidth,
      swapsAxes ? rawWidth : rawHeight,
    );
    if (target === null) return "rejected";

    await sharp(inputPath, inputOptions)
      .rotate()
      .resize(target.width, target.height, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: MAIL_THUMBNAIL_QUALITY, effort: MAIL_THUMBNAIL_EFFORT })
      .toFile(outputPath);

    return "ok";
  } catch {
    await NodeFSP.unlink(outputPath).catch(() => {});
    return "rejected";
  }
}

export async function runMailThumbnailWorker(
  argv: ReadonlyArray<string>,
  sharpModule?: string,
): Promise<number> {
  const moduleId = sharpModule && sharpModule.length > 0 ? sharpModule : "sharp";
  if (argv.length >= 2) {
    const status = await encodeMailThumbnail(argv[0]!, argv[1]!, moduleId);
    return status === "ok" ? 0 : status === "unavailable" ? 3 : 2;
  }

  const lines = NodeReadline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    let request: MailThumbnailWorkerRequest;
    try {
      request = JSON.parse(line) as MailThumbnailWorkerRequest;
    } catch {
      continue;
    }
    const status = await encodeMailThumbnail(request.inputPath, request.outputPath, moduleId);
    const reply: MailThumbnailWorkerReply = { id: request.id, status };
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
  return 0;
}
