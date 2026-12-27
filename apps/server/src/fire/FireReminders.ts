import { FireError, MailDraft, type FireRemindInput, type MailQuestion } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MailFromT3 } from "../mailbox/MailOutbox.ts";

const deliveryTime = Schema.decodeOption(MailDraft.fields.deliverAt);

export const makeRemind = Effect.gen(function* () {
  const mail = yield* Effect.serviceOption(MailFromT3);
  return Effect.fn("FireReminders.remind")(function* ({
    device,
    day,
    at,
    drafts,
  }: FireRemindInput) {
    if (Option.isNone(mail))
      return yield* new FireError({ reason: "unavailable", detail: "This server has no mailbox." });
    const deliverAt = deliveryTime(at);
    if (Option.isNone(deliverAt)) {
      return yield* new FireError({
        reason: "refused",
        detail: "Choose a reminder time with a time zone.",
      });
    }
    const questions = drafts.map(({ id, rev, text, pictures, apps }, index): MailQuestion => {
      const words = text.trim();
      const summary = [`${pictures} picture${pictures === 1 ? "" : "s"}`, apps.join(", ")]
        .filter(Boolean)
        .join(" · ");
      return {
        id: JSON.stringify(["fire", device, id, rev]),
        header: words && pictures ? summary : `Draft ${index + 1}`,
        question: words || summary,
        options: [{ label: words ? "Fire" : "Open" }, { label: "Keep" }, { label: "Delete" }],
        required: false,
      };
    });
    const count = questions.length;
    yield* mail.value
      .schedule(
        { series: `fire:${device}`, day },
        count === 0
          ? null
          : {
              kind: "reminder",
              title: `${count} draft${count === 1 ? "" : "s"} you didn't send`,
              body: `Do you still want to send ${count === 1 ? "this draft" : "these drafts"} from ${device}?`,
              deliverAt: deliverAt.value,
              questions,
            },
      )
      .pipe(
        Effect.mapError(
          (error) =>
            new FireError({
              reason: error._tag === "MailDraftRefusedError" ? "refused" : "unavailable",
              detail: "Couldn't update the draft reminder in your mailbox.",
            }),
        ),
      );
  });
});
