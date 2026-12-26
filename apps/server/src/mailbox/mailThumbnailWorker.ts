// oxlint-disable effecttsgo/global-timers -- the native decoder watchdog runs outside Effect in a separate process.
import * as NodeModule from "node:module";
import * as NodeReadline from "node:readline";
import type Sharp from "sharp";

const MAIL_THUMBNAIL_SHORT_SIDE = 480;
const MAIL_THUMBNAIL_LONG_SIDE = 1440;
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
  readonly maxResidentBytes: number;
}

interface MailThumbnailWorkerReply {
  readonly id: number;
  readonly status: MailThumbnailWorkerStatus;
  readonly retiring?: true;
}

export type MailThumbnailWorkerMessage = { readonly ready: true } | MailThumbnailWorkerReply;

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
  const scaledWidth = Math.max(1, Math.round(width * scale));
  const phoneScreen = height >= width * 1.6 && height <= width * 2.4;
  return {
    width: scaledWidth,
    height: Math.max(1, Math.round(phoneScreen ? (scaledWidth * 5) / 8 : height * scale)),
  };
}

type SharpFactory = typeof Sharp;

function loadSharp(): SharpFactory | null {
  try {
    const sharp = NodeModule.createRequire(import.meta.url)("sharp") as SharpFactory;
    sharp.cache(false);
    sharp.concurrency(1);
    return sharp;
  } catch {
    return null;
  }
}

async function encodeMailThumbnail(
  sharp: SharpFactory,
  { inputPath, outputPath }: MailThumbnailWorkerRequest,
): Promise<MailThumbnailWorkerStatus> {
  try {
    const inputOptions = {
      failOn: "error" as const,
      animated: false,
      pages: 1,
      limitInputPixels: MAIL_THUMBNAIL_MAX_INPUT_PIXELS,
    };
    const metadata = await sharp(inputPath, inputOptions).metadata();
    if (
      !SUPPORTED_SHARP_FORMATS.has(metadata.format) &&
      !(metadata.format === "heif" && metadata.compression === "av1")
    ) {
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
        fit: "cover",
        position: "centre",
        withoutEnlargement: true,
      })
      .webp({ quality: MAIL_THUMBNAIL_QUALITY, effort: MAIL_THUMBNAIL_EFFORT })
      .toFile(outputPath);

    return "ok";
  } catch {
    return "rejected";
  }
}

const writeStdoutLine = (line: string): Promise<void> =>
  new Promise((resolve) => {
    process.stdout.write(`${line}\n`, () => resolve());
  });

export async function runMailThumbnailWorker(): Promise<number> {
  const sharp = loadSharp();
  if (sharp === null) return 3;
  process.stdout.on("error", () => {});
  await writeStdoutLine(JSON.stringify({ ready: true } satisfies MailThumbnailWorkerMessage));
  const lines = NodeReadline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    const request = JSON.parse(line) as MailThumbnailWorkerRequest;
    const watchdog = setInterval(() => {
      if (process.memoryUsage.rss() > request.maxResidentBytes) process.exit(2);
    }, 50);
    let status: MailThumbnailWorkerStatus;
    try {
      status = await encodeMailThumbnail(sharp, request);
    } finally {
      clearInterval(watchdog);
    }
    const retiring = process.memoryUsage.rss() > request.maxResidentBytes;
    const reply: MailThumbnailWorkerReply = retiring
      ? { id: request.id, status, retiring: true }
      : { id: request.id, status };
    await writeStdoutLine(JSON.stringify(reply));
    if (retiring) {
      lines.close();
      process.stdin.destroy();
      process.exit(0);
    }
  }
  return 0;
}
