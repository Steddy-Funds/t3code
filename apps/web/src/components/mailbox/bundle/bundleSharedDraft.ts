import {
  type EnvironmentId,
  MAIL_REPLY_MAX_CHARS,
  type MailDetail,
  type MailId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { changeMailDraft, type MailRef, readMailDraft } from "../mailDraft";
import { keptPerMail, mailKey } from "../mailStorage";
import { composeBundleRowText, splitBundleDraftTexts } from "./mailBundle.logic";

export type BundleSharedWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "no_rows" | "none_loaded" }
  | { readonly ok: false; readonly reason: "too_long"; readonly rowIndex: number };

const pendingBundleShared = keptPerMail(
  "t3code:mail-bundle-pending-shared:v1",
  Schema.Struct({
    bundleId: Schema.String,
    text: Schema.String,
  }),
);

export function readPendingBundleShared(ref: MailRef): {
  readonly bundleId: string;
  readonly text: string;
} | null {
  return pendingBundleShared.read()[mailKey(ref)] ?? null;
}

export function clearPendingBundleShared(
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): void {
  for (const mailId of mailIds) {
    pendingBundleShared.write(mailKey({ environmentId, mailId }), null);
  }
}

export function clearAllPendingBundleShared(): void {
  for (const key of Object.keys(pendingBundleShared.read())) {
    pendingBundleShared.write(key, null);
  }
}

export function readLoadedBundleSharedText(
  environmentId: EnvironmentId,
  rows: ReadonlyArray<{ readonly mailId: MailId; readonly detail: MailDetail | null }>,
): string {
  if (rows.length === 0) return "";
  if (rows.length === 1) {
    return readMailDraft({ environmentId, mailId: rows[0]!.mailId }, rows[0]!.detail).text;
  }
  const loaded = rows.filter(
    (row): row is { readonly mailId: MailId; readonly detail: MailDetail } => row.detail !== null,
  );
  if (loaded.length === 0) return "";
  return splitBundleDraftTexts(
    loaded.map(({ mailId, detail }) => readMailDraft({ environmentId, mailId }, detail).text),
  ).shared;
}

export function writeBundleSharedText({
  environmentId,
  bundleId,
  text,
  rows,
}: {
  readonly environmentId: EnvironmentId;
  readonly bundleId: string;
  readonly text: string;
  readonly rows: ReadonlyArray<{ readonly mailId: MailId; readonly detail: MailDetail | null }>;
}): BundleSharedWriteResult {
  if (rows.length === 0) return { ok: false, reason: "no_rows" };
  if (rows.length === 1) {
    if (text.length > MAIL_REPLY_MAX_CHARS) {
      return { ok: false, reason: "too_long", rowIndex: 0 };
    }
    const only = rows[0]!;
    changeMailDraft({ environmentId, mailId: only.mailId }, (before) =>
      before.text === text ? before : { ...before, text },
    );
    pendingBundleShared.write(mailKey({ environmentId, mailId: only.mailId }), null);
    return { ok: true };
  }

  const loaded: Array<{
    readonly mailId: MailId;
    readonly detail: MailDetail;
    readonly index: number;
  }> = [];
  const unloaded: Array<MailId> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.detail === null) unloaded.push(row.mailId);
    else loaded.push({ mailId: row.mailId, detail: row.detail, index });
  }
  if (loaded.length === 0) return { ok: false, reason: "none_loaded" };

  const freshTexts = loaded.map(
    ({ mailId, detail }) => readMailDraft({ environmentId, mailId }, detail).text,
  );
  const { notes } = splitBundleDraftTexts(freshTexts);
  const nextTexts = notes.map((note) => composeBundleRowText(text, note));
  const tooLongOffset = nextTexts.findIndex((value) => value.length > MAIL_REPLY_MAX_CHARS);
  if (tooLongOffset >= 0) {
    return { ok: false, reason: "too_long", rowIndex: loaded[tooLongOffset]!.index };
  }

  for (let offset = 0; offset < loaded.length; offset += 1) {
    const mailId = loaded[offset]!.mailId;
    const nextRowText = nextTexts[offset]!;
    changeMailDraft({ environmentId, mailId }, (before) =>
      before.text === nextRowText ? before : { ...before, text: nextRowText },
    );
    pendingBundleShared.write(mailKey({ environmentId, mailId }), null);
  }
  for (const mailId of unloaded) {
    pendingBundleShared.write(
      mailKey({ environmentId, mailId }),
      text === "" ? null : { bundleId, text },
    );
  }
  return { ok: true };
}
