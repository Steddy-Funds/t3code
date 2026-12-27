import * as NodeCrypto from "node:crypto";
import * as Base64 from "effect/encoding/Base64";
import { buildAttachmentHashesMap, buildSignedFiles } from "@t3tools/client-runtime/operations";
import { EnvironmentId, type ChatAttachment } from "@t3tools/contracts";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMobileAttachmentHasher, retainedSigningAttachments } from "./attachmentHashes";

const native = {
  files: new Map<string, Uint8Array>(),
  digest: vi.fn((bytes: Uint8Array<ArrayBuffer>) =>
    NodeCrypto.webcrypto.subtle.digest("SHA-256", bytes),
  ),
  read: vi.fn(),
  close: vi.fn(),
  cleanup: vi.fn(),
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

const hasher = createMobileAttachmentHasher({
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
            native.cleanup();
          },
        };
      },
    };
  },
});

const { hashMobileAttachmentBytes, mobileAttachmentHashes, localSetupAttachments } = hasher;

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

  it("uses the asynchronous native digest for a large decoded image already in memory", async () => {
    const bytes = new Uint8Array(1024 * 1024 + 1).fill(129);
    const dataUrl = "data:image/png;base64," + Base64.encode(bytes);
    const image = {
      type: "image" as const,
      name: "large.png",
      mimeType: "image/png",
      sizeBytes: bytes.byteLength,
    };
    const hashes = mobileAttachmentHashes({
      environmentId,
      draftAttachments: [{ ...image, id: "draft", previewUri: dataUrl, dataUrl }],
      attachments: [{ ...image, id: "uploaded" }],
    });
    expect(await hashes()).toEqual({ uploaded: digest(bytes) });
    expect(native.digest).toHaveBeenCalledOnce();
    expect(native.read).not.toHaveBeenCalled();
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

  it("validates the decoded size and base64 of idless inline images without creating a hash key", async () => {
    const image = {
      type: "image",
      name: "inline.png",
      mimeType: "image/png",
      sizeBytes: 3,
    } as const;
    const inlineHashes = (dataUrl: string) =>
      mobileAttachmentHashes({
        environmentId,
        draftAttachments: [{ ...image, id: "draft", dataUrl, previewUri: dataUrl }],
        attachments: [{ ...image, dataUrl }],
      })();
    await expect(inlineHashes("data:image/png;base64,YQ==")).rejects.toThrow("changed");
    await expect(inlineHashes("data:image/png;base64,????")).rejects.toThrow("decoded");
    expect(await inlineHashes("data:image/png;base64,YWJj")).toEqual({});
    expect(native.digest).toHaveBeenCalledOnce();
  });

  it("pins retained hashes only for verified files aligned with the original attachment list", () => {
    const other = file(8);
    const attachments = [retained, other];
    const first = { name: retained.name, sha256: digest("old") };
    const second = { name: other.name, sha256: digest("original") };
    const original = {
      attachments,
      signature: { verdict: { is: "valid" as const }, statement: { files: [first, second] } },
    };
    expect(retainedSigningAttachments([other, retained], original)).toEqual([
      { ...other, sha256: second.sha256 },
      { ...retained, sha256: first.sha256 },
    ]);
    for (const signature of [
      { ...original.signature, verdict: { is: "unknown_key" as const } },
      { ...original.signature, statement: { files: [second, first] } },
      { ...original.signature, statement: { files: [first] } },
    ]) {
      expect(retainedSigningAttachments(attachments, { attachments, signature })).toEqual(
        attachments,
      );
    }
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
    await expect(mobileAttachmentHashes({ ...input, requireLocalBytes: true })()).rejects.toThrow();
    expect(native.refreshAssetUrl).not.toHaveBeenCalled();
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

  it("rehashes setup uploads on the original host before working locally", async () => {
    const { uploadedAttachments, attachmentHashes } = localSetupAttachments(environmentId, {
      attachments: [retained],
      signature: {
        verdict: { is: "valid" },
        statement: { files: [{ name: retained.name, sha256: digest("old") }] },
      },
    });
    expect(uploadedAttachments).toEqual([retained]);
    expect(native.refreshAssetUrl).not.toHaveBeenCalled();
    native.fetch.mockResolvedValueOnce(new Response("old"));
    expect(await attachmentHashes?.()).toEqual({ retained: digest("old") });
    expect(native.refreshAssetUrl).toHaveBeenCalledWith(environmentId, {
      _tag: "attachment",
      attachmentId: retained.id,
    });
    native.fetch.mockResolvedValueOnce(new Response("new"));
    await expect(attachmentHashes?.()).rejects.toThrow("The retained attachment has changed.");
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

  it("keeps the digest or the original download error when temporary cache cleanup races", async () => {
    const bytes = new Uint8Array(1024 * 1024).fill(201);
    native.download
      .mockResolvedValueOnce(bytes)
      .mockRejectedValueOnce(new Error("Download failed"));
    native.cleanup.mockImplementation(() => {
      throw new Error("Already deleted");
    });
    const hashes = mobileAttachmentHashes({
      ...retainedOnly,
      retainedAttachments: [file(bytes.length)],
    });
    expect(await hashes()).toEqual({ uploaded: digest(bytes) });
    await expect(hashes()).rejects.toThrow("Download failed");
    expect(native.cleanup).toHaveBeenCalledTimes(2);
  });

  it.each(["file:///outside.txt", fileUri])(
    "rejects an unowned or missing local file %s without fetching a substitute",
    async (uri) => {
      const bytes = Uint8Array.of(97, 98, 99);
      native.files.set("file:///outside.txt", bytes);
      native.fetch.mockResolvedValue(new Response("abc"));
      await expect(
        mobileAttachmentHashes({
          ...preparedWav(bytes),
          draftAttachments: [{ ...file(3), fileUri: uri }],
        })(),
      ).rejects.toThrow();
      expect(native.refreshAssetUrl).not.toHaveBeenCalled();
      expect(native.fetch).not.toHaveBeenCalled();
      expect(native.download).not.toHaveBeenCalled();
    },
  );

  it("rejects a mismatched attachment list", async () => {
    const prepared = preparedWav(Uint8Array.of(97, 98, 99));
    await expect(mobileAttachmentHashes({ ...prepared, draftAttachments: [] })()).rejects.toThrow();
  });

  it("hashes small and large local files directly and rejects missing or resized files", async () => {
    const small = Uint8Array.of(10, 20, 30, 40);
    const large = new Uint8Array(1024 * 1024 + 5).fill(77);
    const smallUri = "file:///cache/mail-small.bin";
    const largeUri = "file:///cache/mail-large.bin";
    native.files.set(smallUri, small);
    native.files.set(largeUri, large);

    expect(await hasher.hashLocalAttachmentFile(smallUri, small.byteLength)).toBe(digest(small));
    expect(await hasher.hashLocalAttachmentFile(largeUri, large.byteLength)).toBe(digest(large));
    await expect(hasher.hashLocalAttachmentFile(smallUri, small.byteLength + 1)).rejects.toThrow();
    await expect(hasher.hashLocalAttachmentFile("file:///cache/missing.bin", 4)).rejects.toThrow();
  });
});
