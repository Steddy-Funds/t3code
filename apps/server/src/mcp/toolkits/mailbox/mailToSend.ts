import {
  MailDraft,
  type MailDraftFile,
  MailSaidDraft,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as SchemaIssue from "effect/SchemaIssue";

import type { SaidParameters } from "./tools.ts";

type Given<Fields> = { [Key in keyof Fields]?: Exclude<Fields[Key], undefined> };

export const given = <Fields extends object>(fields: Fields) =>
  Record.filter({ ...fields }, Predicate.isNotUndefined) as Given<Fields>;

type AskedFile = NonNullable<SaidParameters["files"]>[number];

export const attachedPage = ({
  html,
  name,
  title,
  height,
  group,
}: Extract<AskedFile, { readonly html: string }>): MailDraftFile => ({
  html,
  title,
  height,
  ...given({ name, group }),
});

export const attachedPath = (
  { name, caption, group, mobile }: Extract<AskedFile, { readonly path: string }>,
  found: { readonly path: string; readonly name?: string | undefined },
): MailDraftFile => ({
  path: found.path,
  ...given({ name: name ?? found.name, caption, group, mobile }),
});

const issueText = SchemaIssue.makeFormatterDefault();

const refusal = (issue: SchemaIssue.Issue) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `Nothing was sent. ${issueText(issue)}`,
  });

export const checkedDraft = (draft: Parameters<typeof MailDraft.makeEffect>[0]) =>
  MailDraft.makeEffect(draft).pipe(Effect.mapError(refusal));

export const checkedSaid = (said: Parameters<typeof MailSaidDraft.makeEffect>[0]) =>
  MailSaidDraft.makeEffect(said).pipe(Effect.mapError(refusal));
