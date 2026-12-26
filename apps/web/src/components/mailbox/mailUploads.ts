import {
  freeFileName,
  mailFileNamesInUse,
  type MailMessages,
} from "@t3tools/client-runtime/state/mailReply";
import * as Effect from "effect/Effect";
import { create } from "zustand";

import { randomUUID } from "~/lib/utils";

import { changeMailDraft, readMailDraft } from "./mailDraft";
import { mailKey, type MailRef } from "./mailStorage";
import { uploadMailFile } from "./mailUpload";

export interface MailUpload {
  readonly id: string;
  readonly file: File;
  readonly part: number;
  readonly stop: AbortController;
}

const AT_ONCE = 3;
const NONE: ReadonlyArray<MailUpload> = [];

const useUploads = create<{
  readonly byMail: Readonly<Record<string, ReadonlyArray<MailUpload>>>;
}>(() => ({ byMail: {} }));

const uploadsOf = (ref: MailRef) => useUploads.getState().byMail[mailKey(ref)] ?? NONE;

export const useMailUploads = (ref: MailRef): ReadonlyArray<MailUpload> =>
  useUploads(({ byMail }) => byMail[mailKey(ref)] ?? NONE);

export const useMailUploadsByMail = (): Readonly<Record<string, ReadonlyArray<MailUpload>>> =>
  useUploads(({ byMail }) => byMail);

function changeUploads(
  ref: MailRef,
  change: (uploads: ReadonlyArray<MailUpload>) => ReadonlyArray<MailUpload>,
) {
  const next = change(uploadsOf(ref));
  useUploads.setState(({ byMail }) => ({ byMail: { ...byMail, [mailKey(ref)]: next } }));
}

const without = (id: string) => (uploads: ReadonlyArray<MailUpload>) =>
  uploads.filter((upload) => upload.id !== id);

export function stopMailUpload(ref: MailRef, { id, stop }: MailUpload): void {
  stop.abort();
  changeUploads(ref, without(id));
}

export function addMailFiles(
  ref: MailRef,
  messages: MailMessages,
  files: ReadonlyArray<File>,
  onFailed: (file: File, error: unknown) => void,
): void {
  const taken = new Set([
    ...mailFileNamesInUse(messages, readMailDraft(ref)),
    ...uploadsOf(ref).map(({ file }) => file.name),
  ]);
  const uploads = files.map((picked): MailUpload => {
    const name = freeFileName(picked.name, taken);
    taken.add(name);
    const file = name === picked.name ? picked : new File([picked], name, { type: picked.type });
    return { id: randomUUID(), file, part: 0, stop: new AbortController() };
  });
  changeUploads(ref, (before) => [...before, ...uploads]);
  const upload = async ({ id, file, stop }: MailUpload) => {
    if (stop.signal.aborted) return;
    try {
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
    }
  };
  void Effect.runPromise(
    Effect.forEach(uploads, (each) => Effect.promise(() => upload(each)), {
      concurrency: AT_ONCE,
      discard: true,
    }),
  );
}
