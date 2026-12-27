import * as NodeCrypto from "node:crypto";
import { buildAttachmentHashesMap, buildSignedFiles } from "@t3tools/client-runtime/operations";
import { EnvironmentId, type ChatAttachment } from "@t3tools/contracts";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMobileAttachmentHasher } from "./attachmentHashes";

const native = {
  files: new Map<string, Uint8Array>(),
  digest: vi.fn((bytes: Uint8Array<ArrayBuffer>) =>
    NodeCrypto.webcrypto.subtle.digest("SHA-256", bytes),
  ),
  read: vi.fn(),
  close: vi.fn(),
  download: vi.fn<() => Promise<Uint8Array>>(),
  fetch: vi.fn<() => Promise<Response>>(),
  refreshAssetUrl: vi.fn<() => Promise<string | null>>(),
};

function readable(bytes: Uint8Array) {
  return {
    size: bytes.byteLength,
    async bytes() {
      if (bytes.byteLength >= 1024 * 1024) throw new Error("Invalid whole-file read");
      return bytes;
    },
    open() {
      let offset = 0;
      return {
        size: bytes.byteLength,
        readBytes: async (length: number) => {
          native.read(length);
          const chunk = bytes.subarray(offset, offset + length);
          offset += chunk.byteLength;
          return chunk;
        },
        close: native.close,
      };
    },
  };
}

const { hashMobileAttachmentBytes, mobileAttachmentHashes } = createMobileAttachmentHasher({
  ...native,
  async files() {
    return {
      documentUri: "file:///documents/",
      local(uri) {
        const bytes = native.files.get(uri);
        return bytes ? readable(bytes) : null;
      },
      temporary() {
        return {
          async download() {
            const bytes = await native.download();
            native.files.set("cache", bytes);
            return readable(bytes);
          },
          remove() {
            native.files.delete("cache");
          },
        };
      },
    };
  },
});

const environmentId = EnvironmentId.make("phone-host");
const digest = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const fileUri = "file:///documents/t3-composer-attachments/recording.wav";
const file = (sizeBytes: number) =>
  ({
    id: "uploaded",
    type: "file",
    mimeType: "audio/wav",
    name: "recording.wav",
    sizeBytes,
  }) as const;
const preparedWav = (bytes: Uint8Array) => ({
  environmentId,
  draftAttachments: [{ ...file(bytes.length), id: "draft", fileUri }],
  attachments: [file(bytes.length)],
});
const retained = { ...file(3), id: "retained", name: "old.wav" };
const retainedOnly = {
  environmentId,
  draftAttachments: [],
  attachments: [],
  retainedAttachments: [retained],
};

beforeEach(() => {
  vi.resetAllMocks();
  native.files.clear();
  native.refreshAssetUrl.mockResolvedValue("https://host.test/asset");
});

describe("mobile attachment signing", () => {
  it("passes only the submitted byte view to the native digest", async () => {
    const bytes = Uint8Array.of(99, 97, 98, 99, 42);
    expect(await hashMobileAttachmentBytes(bytes.subarray(1, 4))).toBe(digest("abc"));
    expect(native.digest).toHaveBeenCalledOnce();
  });

  it("includes the exact WAV header and samples, lazily under the upload ID", async () => {
    const s16le = Uint8Array.of(1, 0, 255, 127, 0, 128);
    const wav = encodeSpeechWav({ s16le });
    const hashes = mobileAttachmentHashes(preparedWav(wav));
    native.files.set(fileUri, wav);
    expect(await hashes()).toEqual({ uploaded: digest(wav) });
    expect(digest(wav)).not.toBe(digest(s16le));
  });

  it("streams long recordings through bounded reads and closes even on read failure", async () => {
    const wav = encodeSpeechWav({ s16le: new Uint8Array(1024 * 1024 + 2).fill(187) });
    native.files.set(fileUri, wav);
    const hashes = mobileAttachmentHashes(preparedWav(wav));
    expect(await hashes()).toEqual({ uploaded: digest(wav) });
    expect(native.read.mock.calls.length).toBeGreaterThan(1);
    expect(native.digest).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledOnce();
    native.read.mockImplementationOnce(() => {
      throw new Error("Read failed");
    });
    await expect(hashes()).rejects.toThrow("Read failed");
    expect(native.close).toHaveBeenCalledTimes(2);
  });

  it("keeps retained, inline and uploaded files in order and hashes decoded bytes, not the paste digest", async () => {
    const base64 = "AP8B";
    const dataUrl = "data:image/png;base64," + base64;
    const image = { type: "image", name: "new.png", mimeType: "image/png", sizeBytes: 3 } as const;
    const draft = {
      ...image,
      id: "draft",
      previewUri: dataUrl,
      dataUrl,
      contentDigest: digest(base64),
    };
    const inline = { ...image, dataUrl };
    const uploaded = { ...image, id: "upload" };
    native.fetch.mockResolvedValue(new Response("old"));
    const hashes = mobileAttachmentHashes({
      ...retainedOnly,
      retainedAttachments: [{ ...retained, sha256: digest("old") }],
      draftAttachments: [draft, { ...draft, id: "second" }],
      attachments: [inline, uploaded],
    });
    expect(native.refreshAssetUrl).not.toHaveBeenCalled();
    const attachmentHashes = await hashes();
    const hash = digest(Uint8Array.of(0, 255, 1));
    expect(attachmentHashes).toEqual({ retained: digest("old"), upload: hash });
    expect(native.refreshAssetUrl).toHaveBeenCalledWith(environmentId, {
      _tag: "attachment",
      attachmentId: "retained",
    });
    const persistedAttachments: ChatAttachment[] = [
      retained,
      { ...image, id: "new-id" },
      { ...uploaded, id: "claimed" },
    ];
    const map = await buildAttachmentHashesMap({
      originalAttachments: [retained, inline, uploaded],
      persistedAttachments,
      attachmentHashes,
    });
    expect(buildSignedFiles(persistedAttachments, map)).toEqual({
      ok: true,
      files: [
        { name: retained.name, sha256: digest("old") },
        { name: image.name, sha256: hash },
        { name: image.name, sha256: hash },
      ],
    });
  });

  it("reauthorizes remote-only draft bytes and rejects stale upload bindings", async () => {
    const attachment = {
      type: "image" as const,
      id: "remote",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const draft = {
      ...attachment,
      id: "draft",
      previewUri: "https://stale.invalid/image",
      uploadedAttachmentId: attachment.id,
      uploadEnvironmentId: environmentId,
    };
    const input = { environmentId, draftAttachments: [draft], attachments: [attachment] };
    native.fetch.mockResolvedValueOnce(new Response("abc"));
    expect(await mobileAttachmentHashes(input)()).toEqual({ remote: digest("abc") });
    expect(native.fetch).toHaveBeenCalledWith("https://host.test/asset");
    for (const changed of [
      { ...draft, uploadedAttachmentId: "old" },
      { ...draft, uploadEnvironmentId: EnvironmentId.make("other-host") },
    ]) {
      await expect(
        mobileAttachmentHashes({ ...input, draftAttachments: [changed] })(),
      ).rejects.toThrow();
    }
    expect(native.fetch).toHaveBeenCalledOnce();
  });

  it("refuses missing, truncated, changed or unauthorised retained bytes", async () => {
    const hashes = mobileAttachmentHashes(retainedOnly);
    native.refreshAssetUrl.mockResolvedValueOnce(null);
    await expect(hashes()).rejects.toThrow();
    expect(native.fetch).not.toHaveBeenCalled();
    native.fetch.mockResolvedValueOnce(new Response("old", { status: 403 }));
    await expect(hashes()).rejects.toThrow();
    native.fetch.mockResolvedValueOnce(new Response("ab"));
    await expect(hashes()).rejects.toThrow();
    native.fetch.mockResolvedValueOnce(new Response("new"));
    await expect(
      mobileAttachmentHashes({
        ...retainedOnly,
        retainedAttachments: [{ ...retained, sha256: digest("old") }],
      })(),
    ).rejects.toThrow();
  });

  it("streams a large authenticated download and removes the temporary copy", async () => {
    const bytes = new Uint8Array(1024 * 1024 + 7).fill(203);
    native.download.mockResolvedValue(bytes);
    const hashes = mobileAttachmentHashes({
      ...retainedOnly,
      retainedAttachments: [file(bytes.length)],
    });
    expect(await hashes()).toEqual({ uploaded: digest(bytes) });
    expect(native.files.size).toBe(0);
    expect(native.fetch).not.toHaveBeenCalled();
  });

  it("does not read an unowned path or sign a mismatched list", async () => {
    const bytes = Uint8Array.of(97, 98, 99);
    const prepared = preparedWav(bytes);
    native.files.set("file:///outside.txt", bytes);
    native.refreshAssetUrl.mockResolvedValue(null);
    await expect(
      mobileAttachmentHashes({
        ...prepared,
        draftAttachments: [{ ...file(3), fileUri: "file:///outside.txt" }],
      })(),
    ).rejects.toThrow();
    await expect(mobileAttachmentHashes({ ...prepared, draftAttachments: [] })()).rejects.toThrow();
  });
});
