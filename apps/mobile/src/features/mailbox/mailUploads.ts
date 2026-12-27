import {
  freeFileName,
  mailFileNamesInUse,
  type MailMessages,
} from "@t3tools/client-runtime/state/mailReply";
import type { EnvironmentId, MailId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { useSyncExternalStore } from "react";

import { removePersistedComposerAttachmentFile } from "../../lib/composerImages";
import { uuidv4 } from "../../lib/uuid";
import { changeMailDraft, readMailDraft } from "./mailDraft";
import { mailKey, type MailRef } from "./mailStorage";
import { type LocalMailUploadFile, uploadMailFile } from "./mailUpload";

export interface MailUpload {
  readonly id: string;
  readonly file: LocalMailUploadFile;
  readonly part: number;
  readonly stop: AbortController;
}

const AT_ONCE = 3;
const NONE: ReadonlyArray<MailUpload> = [];

let byMail: Readonly<Record<string, ReadonlyArray<MailUpload>>> = {};
let preparingByMail: Readonly<Record<string, number>> = {};
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const subscribeUploads = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const uploadsOf = (ref: MailRef) => byMail[mailKey(ref)] ?? NONE;

const EMPTY_BY_MAIL: Readonly<Record<string, ReadonlyArray<MailUpload>>> = {};
const EMPTY_PREPARING: Readonly<Record<string, number>> = {};

export function beginMailUploadPrep(ref: MailRef, fileCount = 1): () => void {
  const count = Math.max(1, fileCount);
  const key = mailKey(ref);
  preparingByMail = { ...preparingByMail, [key]: (preparingByMail[key] ?? 0) + count };
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const nextCount = (preparingByMail[key] ?? count) - count;
    if (nextCount > 0) {
      preparingByMail = { ...preparingByMail, [key]: nextCount };
    } else {
      const { [key]: _removed, ...rest } = preparingByMail;
      preparingByMail = rest;
    }
    notify();
  };
}

export function isMailUploading(ref: MailRef): boolean {
  const key = mailKey(ref);
  return (byMail[key]?.length ?? 0) > 0 || (preparingByMail[key] ?? 0) > 0;
}

export function isAnyMailUploading(
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): boolean {
  return mailIds.some((mailId) => isMailUploading({ environmentId, mailId }));
}

export function useMailUploads(ref: MailRef): ReadonlyArray<MailUpload> {
  const key = mailKey(ref);
  return useSyncExternalStore(
    subscribeUploads,
    () => byMail[key] ?? NONE,
    () => NONE,
  );
}

export function useIsMailUploading(ref: MailRef): boolean {
  const key = mailKey(ref);
  return useSyncExternalStore(
    subscribeUploads,
    () => (byMail[key]?.length ?? 0) > 0 || (preparingByMail[key] ?? 0) > 0,
    () => false,
  );
}

export function useMailPreparingCount(ref: MailRef): number {
  const key = mailKey(ref);
  return useSyncExternalStore(
    subscribeUploads,
    () => preparingByMail[key] ?? 0,
    () => 0,
  );
}

export function useMailUploadsByMail(): Readonly<Record<string, ReadonlyArray<MailUpload>>> {
  return useSyncExternalStore(
    subscribeUploads,
    () => byMail,
    () => EMPTY_BY_MAIL,
  );
}

export function useMailPreparingByMail(): Readonly<Record<string, number>> {
  return useSyncExternalStore(
    subscribeUploads,
    () => preparingByMail,
    () => EMPTY_PREPARING,
  );
}

function changeUploads(
  ref: MailRef,
  change: (uploads: ReadonlyArray<MailUpload>) => ReadonlyArray<MailUpload>,
) {
  const key = mailKey(ref);
  const next = change(uploadsOf(ref));
  byMail = { ...byMail, [key]: next };
  notify();
}

const without = (id: string) => (uploads: ReadonlyArray<MailUpload>) =>
  uploads.filter((upload) => upload.id !== id);

export function stopMailUpload(ref: MailRef, { id, stop }: MailUpload): void {
  stop.abort();
  changeUploads(ref, without(id));
}

export function releaseMailUploadFiles(files: ReadonlyArray<LocalMailUploadFile>): void {
  for (const file of files) {
    void removePersistedComposerAttachmentFile(file.uri);
  }
}

export function addMailFiles(
  ref: MailRef,
  messages: MailMessages,
  files: ReadonlyArray<LocalMailUploadFile>,
  onFailed: (file: LocalMailUploadFile, error: unknown) => void,
): void {
  const taken = new Set([
    ...mailFileNamesInUse(messages, readMailDraft(ref)),
    ...uploadsOf(ref).map(({ file }) => file.name),
  ]);
  const uploads = files.map((picked): MailUpload => {
    const name = freeFileName(picked.name, taken);
    taken.add(name);
    const file = name === picked.name ? picked : { ...picked, name };
    return { id: uuidv4(), file, part: 0, stop: new AbortController() };
  });
  changeUploads(ref, (before) => [...before, ...uploads]);
  const upload = async ({ id, file, stop }: MailUpload) => {
    try {
      if (stop.signal.aborted) return;
      const added = await uploadMailFile({
        ...ref,
        file,
        signal: stop.signal,
        onProgress: (part) =>
          changeUploads(ref, (all) =>
            all.map((each) => (each.id === id ? { ...each, part } : each)),
          ),
      });
      if (stop.signal.aborted) return;
      changeMailDraft(ref, (reply) => ({ ...reply, files: [...reply.files, added] }));
    } catch (error) {
      if (!stop.signal.aborted) onFailed(file, error);
    } finally {
      changeUploads(ref, without(id));
      void removePersistedComposerAttachmentFile(file.uri);
    }
  };
  void Effect.runPromise(
    Effect.forEach(uploads, (each) => Effect.promise(() => upload(each)), {
      concurrency: AT_ONCE,
      discard: true,
    }),
  );
}
