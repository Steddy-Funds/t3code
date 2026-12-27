import { sha256 } from "@noble/hashes/sha2.js";
import type {
  ChatAttachment,
  EnvironmentId,
  Sha256Hex,
  SignatureVerdict,
  SignedStatement,
  UploadChatAttachment,
} from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
import type { File } from "expo-file-system";

import { resolveOwnedComposerAttachmentFileUri } from "./composerAttachmentFiles";
import type { DraftComposerAttachment } from "./composerImages";

const STREAM_THRESHOLD = 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;

interface AttachmentFile {
  readonly size: number | null;
  bytes(): Promise<Uint8Array>;
  open(): {
    readonly size: number | null;
    readBytes(length: number): Promise<Uint8Array>;
    close(): void;
  };
}

interface AttachmentSources {
  digest(bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
  files(): Promise<{
    documentUri: string;
    local(uri: string): AttachmentFile | null;
    temporary(): {
      download(url: string): Promise<AttachmentFile>;
      remove(): void;
    };
  }>;
  refreshAssetUrl: typeof import("../state/assets").refreshAssetUrl;
  fetch(url: string): Promise<Pick<Response, "ok" | "arrayBuffer">>;
}

function checkSize(actual: number | null, expected: number) {
  if (actual === null || Number(actual) <= 0 || Number(actual) !== expected) {
    throw new Error("The attachment is missing or has changed.");
  }
}

interface OriginalMessageAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly signature?:
    | {
        readonly verdict: SignatureVerdict;
        readonly statement: Pick<SignedStatement, "files">;
      }
    | undefined;
}

export function retainedSigningAttachments(
  keptAttachments: ReadonlyArray<ChatAttachment>,
  original: OriginalMessageAttachments | undefined,
) {
  if (original?.signature?.verdict.is !== "valid") return keptAttachments;
  const { files } = original.signature.statement;
  if (files.length !== original.attachments.length) return keptAttachments;
  return keptAttachments.map((attachment) => {
    const index = original.attachments.findIndex((item) => item.id === attachment.id);
    const file = files[index];
    return file?.name === attachment.name ? { ...attachment, sha256: file.sha256 } : attachment;
  });
}

export function createMobileAttachmentHasher(sources: AttachmentSources) {
  async function hashMobileAttachmentBytes(bytes: Uint8Array): Promise<Sha256Hex> {
    const view =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? new Uint8Array(bytes.buffer)
        : Uint8Array.from(bytes);
    return Hex.encode(new Uint8Array(await sources.digest(view)));
  }

  async function hashFile(file: AttachmentFile, size: number): Promise<Sha256Hex> {
    checkSize(file.size, size);
    if (size < STREAM_THRESHOLD) {
      const bytes = await file.bytes();
      checkSize(bytes.byteLength, size);
      return hashMobileAttachmentBytes(bytes);
    }
    const handle = file.open();
    try {
      const hash = sha256.create();
      let read = 0;
      while (read < size) {
        const chunk = await handle.readBytes(Math.min(CHUNK_BYTES, size - read));
        if (!chunk.byteLength) break;
        hash.update(chunk);
        read += chunk.byteLength;
      }
      checkSize(read, size);
      checkSize(handle.size, size);
      return Hex.encode(hash.digest());
    } finally {
      handle.close();
    }
  }

  async function hashRemote(environmentId: EnvironmentId, attachment: ChatAttachment) {
    const url = await sources.refreshAssetUrl(environmentId, {
      _tag: "attachment",
      attachmentId: attachment.id,
    });
    if (!url) throw new Error("The attachment is unavailable.");
    const size = attachment.sizeBytes;
    if (size >= STREAM_THRESHOLD) {
      const file = (await sources.files()).temporary();
      try {
        return await hashFile(await file.download(url), size);
      } finally {
        try {
          file.remove();
        } catch {}
      }
    }
    const response = await sources.fetch(url);
    if (!response.ok) throw new Error("The attachment is unavailable.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    checkSize(bytes.byteLength, size);
    return hashMobileAttachmentBytes(bytes);
  }

  function hashDataUrl(dataUrl: string, size: number) {
    const comma = dataUrl.indexOf(",");
    if (comma === -1 || !/^data:.*;base64$/i.test(dataUrl.slice(0, comma))) {
      throw new Error("The attachment is not a base64 data URL.");
    }
    const decoded = Base64.decode(dataUrl.slice(comma + 1));
    if (Result.isFailure(decoded)) throw new Error("The attachment could not be decoded.");
    checkSize(decoded.success.byteLength, size);
    return hashMobileAttachmentBytes(decoded.success);
  }

  async function hashUploaded(
    environmentId: EnvironmentId,
    attachment: ChatAttachment,
    draft: DraftComposerAttachment,
    requireLocalBytes: boolean,
  ) {
    if (draft.fileUri !== undefined) {
      const files = await sources.files();
      const uri = resolveOwnedComposerAttachmentFileUri(draft.fileUri, files.documentUri);
      const file = uri === null ? null : files.local(uri);
      if (file === null) throw new Error("The attachment is missing or has changed.");
      return hashFile(file, attachment.sizeBytes);
    }
    if (draft.type === "image" && draft.dataUrl !== undefined) {
      return hashDataUrl(draft.dataUrl, attachment.sizeBytes);
    }
    if (requireLocalBytes) throw new Error("Missing attachment bytes");
    return hashRemote(environmentId, attachment);
  }

  function mobileAttachmentHashes(input: {
    readonly environmentId: EnvironmentId;
    readonly draftAttachments: ReadonlyArray<DraftComposerAttachment>;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly requireLocalBytes?: boolean;
    readonly retainedAttachments?: ReadonlyArray<ChatAttachment & { readonly sha256?: Sha256Hex }>;
  }) {
    return async (): Promise<Readonly<Record<string, Sha256Hex>>> => {
      const { attachments, draftAttachments, environmentId } = input;
      if (draftAttachments.length !== attachments.length) {
        throw new Error("The uploaded attachment list has changed.");
      }
      const hashes = new Map<string, Sha256Hex>();
      for (const attachment of input.retainedAttachments ?? []) {
        const hash = await hashRemote(environmentId, attachment);
        if (attachment.sha256 !== undefined && hash !== attachment.sha256) {
          throw new Error("The retained attachment has changed.");
        }
        hashes.set(attachment.id, hash);
      }
      for (const [index, attachment] of attachments.entries()) {
        const draft = draftAttachments[index];
        if (!draft || draft.sizeBytes !== attachment.sizeBytes || draft.name !== attachment.name) {
          throw new Error("The uploaded attachment has changed.");
        }
        if ("dataUrl" in attachment) {
          const hash = await hashDataUrl(attachment.dataUrl, attachment.sizeBytes);
          if (attachment.id !== undefined) hashes.set(attachment.id, hash);
          continue;
        }
        if (
          (draft.uploadedAttachmentId !== undefined &&
            draft.uploadedAttachmentId !== attachment.id) ||
          (draft.uploadEnvironmentId !== undefined && draft.uploadEnvironmentId !== environmentId)
        ) {
          throw new Error("The uploaded attachment has changed.");
        }
        hashes.set(
          attachment.id,
          await hashUploaded(environmentId, attachment, draft, input.requireLocalBytes === true),
        );
      }
      return Object.fromEntries(hashes);
    };
  }

  function localSetupAttachments(
    environmentId: EnvironmentId,
    setupMessage: OriginalMessageAttachments,
  ) {
    const uploadedAttachments = setupMessage.attachments;
    if (uploadedAttachments.length === 0) return { uploadedAttachments };
    return {
      uploadedAttachments,
      attachmentHashes: mobileAttachmentHashes({
        environmentId,
        draftAttachments: [],
        attachments: [],
        retainedAttachments: retainedSigningAttachments(uploadedAttachments, setupMessage),
      }),
    };
  }

  async function hashLocalAttachmentFile(uri: string, size: number): Promise<Sha256Hex> {
    const file = (await sources.files()).local(uri);
    if (file === null) throw new Error("The attachment is missing or has changed.");
    return hashFile(file, size);
  }

  return {
    hashLocalAttachmentFile,
    hashMobileAttachmentBytes,
    mobileAttachmentHashes,
    localSetupAttachments,
  };
}

const hasher = createMobileAttachmentHasher({
  async digest(bytes) {
    const { CryptoDigestAlgorithm, digest } = await import("expo-crypto");
    return digest(CryptoDigestAlgorithm.SHA256, bytes);
  },
  async files() {
    const { File, FileMode, Paths } = await import("expo-file-system");
    const { uuidv4 } = await import("./uuid");
    const readable = (file: File): AttachmentFile => ({
      size: file.size,
      bytes: () => file.bytes(),
      open: () => file.open(FileMode.ReadOnly),
    });
    return {
      documentUri: Paths.document.uri,
      local(uri) {
        const file = new File(uri);
        return file.exists ? readable(file) : null;
      },
      temporary() {
        const file = new File(Paths.cache, `t3-sign-${uuidv4()}`);
        return {
          download: async (url) => readable(await File.downloadFileAsync(url, file)),
          remove: () => {
            if (file.exists) file.delete();
          },
        };
      },
    };
  },
  async refreshAssetUrl(environmentId, resource) {
    const { refreshAssetUrl } = await import("../state/assets");
    return refreshAssetUrl(environmentId, resource);
  },
  async fetch(url) {
    const { fetch } = await import("expo/fetch");
    return fetch(url);
  },
});

export const {
  hashLocalAttachmentFile,
  hashMobileAttachmentBytes,
  mobileAttachmentHashes,
  localSetupAttachments,
} = hasher;
