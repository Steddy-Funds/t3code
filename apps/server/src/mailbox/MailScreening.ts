import {
  type MailAlreadyClosedError,
  type MailboxError,
  MailboxNotAvailableError,
  MailId,
  type MailNotFoundError,
  type MailQuestion,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class MailNotYoursToScreenError extends Schema.TaggedError<MailNotYoursToScreenError>()(
  "MailNotYoursToScreenError",
  { mailId: MailId, by: ThreadId },
) {
  override get message() {
    return "Only the side chat that was given this mail may decide on it.";
  }
}

export type MailVerdict =
  | { readonly action: "admit"; readonly question?: MailQuestion }
  | {
      readonly action: "bundle";
      readonly withMails: readonly [MailId, ...ReadonlyArray<MailId>];
      readonly title: string;
      readonly message?: string;
    }
  | { readonly action: "return"; readonly policyAgentWords: string };

export class MailScreening extends Context.Service<
  MailScreening,
  {
    readonly decide: (input: {
      readonly by: ThreadId;
      readonly mailId: MailId;
      readonly verdict: MailVerdict;
    }) => Effect.Effect<
      void,
      MailNotYoursToScreenError | MailNotFoundError | MailAlreadyClosedError | MailboxError
    >;
  }
>()("t3/mailbox/MailScreening") {}

export const layer = Layer.succeed(MailScreening, {
  decide: Effect.fn("MailScreening.decide")(() =>
    Effect.fail(new MailboxNotAvailableError({ operation: "screening.decide" })),
  ),
});
