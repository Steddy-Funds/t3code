import { type MailboxError, MailId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { admitted } from "./mailRecord.ts";
import { incomingOf } from "./mailStanding.ts";
import * as MailStore from "./MailStore.ts";

export class MailNotYoursToScreenError extends Schema.TaggedError<MailNotYoursToScreenError>()(
  "MailNotYoursToScreenError",
  { mailId: MailId, by: ThreadId },
) {
  override get message() {
    return "Only the side chat that was given this mail may decide on it.";
  }
}

export class MailScreenedAlreadyError extends Schema.TaggedError<MailScreenedAlreadyError>()(
  "MailScreenedAlreadyError",
  { mailId: MailId },
) {
  override get message() {
    return "This mail no longer waits for you: it was decided on, the 5 minutes are over, or the user took it up. There is nothing left to do here.";
  }
}

export class MailWithUserError extends Schema.TaggedError<MailWithUserError>()(
  "MailWithUserError",
  { mailId: MailId },
) {
  override get message() {
    return "The user has opened this mail already, so it can't be returned. Admit it.";
  }
}

export type MailVerdict =
  | { readonly action: "admit" }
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
      MailNotYoursToScreenError | MailScreenedAlreadyError | MailWithUserError | MailboxError
    >;
  }
>()("t3/mailbox/MailScreening") {}

const make = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;

  const decide: MailScreening["Service"]["decide"] = Effect.fn("MailScreening.decide")(function* ({
    by,
    mailId,
    verdict,
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const notYours = new MailNotYoursToScreenError({ mailId, by });
    const record = yield* store
      .load(mailId, now)
      .pipe(Effect.catchTags({ MailNotFoundError: () => Effect.fail(notYours) }));
    if (record.screenerThreadId !== by) return yield* notYours;
    if (incomingOf(record.standing)?.waitsFor !== "screener") {
      return yield* new MailScreenedAlreadyError({ mailId });
    }
    if (verdict.action === "admit") {
      yield* store.update(record, admitted(record, now), now);
      yield* store.event(mailId, "screened", now);
      return;
    }
    if (record.standing.state !== "incoming" || (yield* store.wasOpened(mailId))) {
      return yield* new MailWithUserError({ mailId });
    }
    const { policyAgentWords } = verdict;
    yield* store.update(
      record,
      { standing: { state: "closed", outcome: "returned", closedAt: now, policyAgentWords } },
      now,
    );
    yield* store.event(mailId, "returned", now);
  }, store.change("screening.decide"));

  return MailScreening.of({ decide });
});

export const layer = Layer.effect(MailScreening, make);
