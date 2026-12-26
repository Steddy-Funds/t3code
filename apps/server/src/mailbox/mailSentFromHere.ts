import { MailId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FindMailSentFromHere, type MailSentFromHere } from "../orchestration-v2/QuickActions.ts";
import * as OutboxStore from "./OutboxStore.ts";

const decodeMailId = Schema.decodeUnknownOption(MailId);

export const findMailIn = (store: OutboxStore.OutboxStore["Service"]) =>
  Effect.fn("findMailSentFromHere")(function* (said: string) {
    const mailId = decodeMailId(said);
    if (Option.isNone(mailId)) return null;
    const mail = yield* store
      .mail(mailId.value)
      .pipe(store.read("outbox.sentFromHere"), Effect.orDie);
    if (mail === null || mail.threadId === null) return null;
    const { threadId, key, envelope } = mail;
    const sent: MailSentFromHere = {
      origin: envelope.from.origin === "t3" ? "t3" : "agent",
      threadId,
      key,
      actions: envelope.draft.actions ?? [],
    };
    return sent;
  });

export const layer = Layer.effect(
  FindMailSentFromHere,
  Effect.map(OutboxStore.OutboxStore, findMailIn),
);
