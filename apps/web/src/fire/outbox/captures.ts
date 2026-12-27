import {
  type DesktopBridge,
  type DesktopFireCaptureEvent,
  type DesktopSnapShot,
  type DesktopSnapShotId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
} from "@t3tools/contracts";
import { readResizeImageAttachments } from "~/hooks/useResizeImageAttachments";
import { resizeSnapShotSource } from "~/lib/snapShotSource";
import { randomUUID } from "~/lib/utils";
import type { FireEntryPicture } from "./database";
import type { FireEntries } from "./store";

type CaptureBridge = Pick<
  DesktopBridge,
  "onCapture" | "readCapture" | "acknowledgeCapture" | "discardCapture" | "listPendingCaptures"
>;

export type CaptureStatus = "permission" | "failed" | undefined;

const SUPPORTED_IMAGE_MIME_TYPES = new Set<string>(PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES);

async function transcodeToPng(file: File): Promise<File | undefined> {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("unreadable"));
      element.src = url;
    });
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) return undefined;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.drawImage(image, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return undefined;
    const stem = (file.name.trim() || "image").replace(/\.[^.]+$/, "");
    return new File([blob], `${stem}.png`, { type: "image/png", lastModified: file.lastModified });
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function pastedPicture(original: File): Promise<FireEntryPicture | undefined> {
  const { prepareImageForAttachment } = await import("~/lib/imageCompression");
  const resize = readResizeImageAttachments();
  let prepared = await prepareImageForAttachment(original, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
    resize,
  });
  if (!prepared.ok) return;
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(prepared.file.type.toLowerCase())) {
    const converted = await transcodeToPng(prepared.file);
    if (!converted) return;
    prepared = await prepareImageForAttachment(converted, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize,
    });
    if (!prepared.ok || !SUPPORTED_IMAGE_MIME_TYPES.has(prepared.file.type.toLowerCase())) return;
  }
  const { file, imageSize } = prepared;
  return {
    id: randomUUID(),
    name: file.name.trim().slice(0, 255) || "image.png",
    mimeType: file.type,
    blob: file,
    ...imageSize,
  };
}

async function screenshot(capture: DesktopSnapShot) {
  const { dataUrlToFile } = await import("~/lib/imageCompression");
  const original = dataUrlToFile(capture.dataUrl, capture.name, capture.mimeType);
  const picture = await pastedPicture(original);
  if (!picture) return;
  const size =
    picture.width && picture.height ? { width: picture.width, height: picture.height } : undefined;
  return {
    ...picture,
    id: capture.id,
    captureId: capture.id,
    source: resizeSnapShotSource(capture.source, size),
  };
}

async function identical(picture: FireEntryPicture, other: FireEntryPicture | undefined) {
  if (!other?.source || picture.blob.size !== other.blob.size) return false;
  const left = new Uint8Array(await picture.blob.arrayBuffer());
  const right = new Uint8Array(await other.blob.arrayBuffer());
  return left.every((byte, i) => byte === right[i]);
}

export function createFireCaptures(
  entries: FireEntries,
  bridge: CaptureBridge,
  status: (entryId: string, value: CaptureStatus) => void,
  onError: (error: unknown) => void,
) {
  const early = new Map<DesktopSnapShotId, DesktopFireCaptureEvent>();
  const dropped = new Set<DesktopSnapShotId>();
  const owner = (id: DesktopSnapShotId) =>
    entries.all().find((entry) => entry.pictures.some((picture) => picture.captureId === id));

  async function discard(id: DesktopSnapShotId, pending = false) {
    if (!early.delete(id) && pending) dropped.add(id);
    await bridge.discardCapture?.(id);
  }

  async function complete(event: DesktopFireCaptureEvent) {
    const { id } = event;
    if (dropped.delete(id)) {
      await bridge.discardCapture?.(id);
      return;
    }
    const entry = owner(id);
    if (!entry) {
      early.set(id, event);
      return;
    }
    if (!entry.pictures.find((picture) => picture.captureId === id)?.pendingCapture) {
      await bridge.acknowledgeCapture?.(id);
      return;
    }
    const picture =
      event.state === "ready" && bridge.readCapture
        ? await bridge
            .readCapture(id)
            .then(screenshot)
            .catch(() => undefined)
        : undefined;
    if (!picture) {
      await entries.updatePictures(
        entry.id,
        (pictures) => pictures.filter((item) => item.captureId !== id),
        "capture",
      );
      if (event.state === "ready") await discard(id);
      status(
        entry.id,
        event.reason === "permission"
          ? "permission"
          : event.reason === "disabled" || event.state === "off"
            ? undefined
            : "failed",
      );
      return;
    }
    const pictures = owner(id)?.pictures ?? [];
    const index = pictures.findIndex((item) => item.captureId === id);
    if (index < 0) return discard(id);
    const previous = pictures[index - 1];
    const following = pictures[index + 1];
    const duplicate = await identical(picture, previous);
    const repeat = await identical(picture, following);
    const saved = await entries.updatePictures(
      entry.id,
      (latest) => {
        const position = latest.findIndex((item) => item.captureId === id);
        if (position < 0) return latest;
        const before =
          duplicate && latest[position - 1]?.id === previous?.id ? latest[position - 1] : undefined;
        const after =
          repeat && latest[position + 1]?.id === following?.id ? latest[position + 1] : undefined;
        const kept = after?.hidden ? after : (before ?? after ?? picture);
        const start = before ? position - 1 : position;
        const end = after ? position + 2 : position + 1;
        return [...latest.slice(0, start), kept, ...latest.slice(end)];
      },
      "capture",
    );
    if (saved?.pictures.some((item) => item.captureId === id && !item.pendingCapture)) {
      await bridge.acknowledgeCapture?.(id);
    } else await discard(id);
    status(entry.id, undefined);
  }

  let chain = Promise.resolve();
  function receive(event: DesktopFireCaptureEvent) {
    const task = chain.then(() => complete(event));
    chain = task.catch(onError);
    return task;
  }

  return {
    receive,
    discard,
    listen: () =>
      bridge.onCapture?.((event) => {
        void receive(event);
      }) ?? (() => {}),
    async recover() {
      for (const capture of (await bridge.listPendingCaptures?.()) ?? []) {
        await receive({ id: capture.id, state: "ready" });
      }
    },
    async attached(id: DesktopSnapShotId) {
      const event = early.get(id);
      if (!event) return;
      early.delete(id);
      await receive(event);
    },
    async remove(entryId: string, picture: FireEntryPicture) {
      await entries.updatePictures(entryId, (pictures) =>
        pictures.filter((item) => item.id !== picture.id),
      );
      if (picture.captureId) await discard(picture.captureId, picture.pendingCapture);
    },
    async expire(entryId: string, now: number) {
      const row = entries.record(entryId);
      if (
        !row ||
        row.order === undefined ||
        row.entry.deletedAt ||
        row.editing ||
        now < Date.parse(row.entry.input.firedAt) + 4_000
      )
        return;
      const pending = row.entry.pictures.filter((item) => item.pendingCapture);
      if (!pending.length) return;
      const pictures = row.entry.pictures.filter((item) => !item.pendingCapture);
      const state = row.entry.state === "capturing" ? "waiting" : row.entry.state;
      const saved = await entries.commit(row, { ...row, entry: { ...row.entry, pictures, state } });
      if (saved)
        await Promise.all(pending.map((item) => item.captureId && discard(item.captureId, true)));
    },
  };
}

export type FireCaptures = ReturnType<typeof createFireCaptures>;
