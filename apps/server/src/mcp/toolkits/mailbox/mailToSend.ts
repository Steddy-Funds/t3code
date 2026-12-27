import {
  MailDraft,
  type MailDraftFile,
  MailSaidDraft,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import type { UserClock } from "../../../userClock/UserClock.ts";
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

const readInstant = Schema.decodeEffect(MailDraft.fields.deliverAt.schema);

export const deliveryTime = (clock: UserClock["Service"], time: string | undefined) => {
  if (time === undefined) return Effect.undefined;
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.(\d+))?$/.exec(time);
  if (!local) {
    return readInstant(time).pipe(Effect.mapError(({ issue }) => refusal(issue)));
  }
  const milliseconds = Number((local[2] ?? "").slice(0, 3).padEnd(3, "0"));
  return clock.at(local[1]!).pipe(
    Effect.catchTags({ TimePassedError: ({ moment }) => Effect.succeed(moment) }),
    Effect.map((moment) => DateTime.formatIso(DateTime.add(moment, { milliseconds }))),
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            error._tag === "UserClockUnknownError"
              ? "The user's time zone isn't known. Include an offset in `deliverAt`."
              : "Pass an ISO date and time in `deliverAt`.",
        }),
    ),
  );
};

export const checkedDraft = (draft: Parameters<typeof MailDraft.makeEffect>[0]) =>
  MailDraft.makeEffect(draft).pipe(Effect.mapError(refusal));

export const checkedSaid = (said: Parameters<typeof MailSaidDraft.makeEffect>[0]) =>
  MailSaidDraft.makeEffect(said).pipe(Effect.mapError(refusal));
