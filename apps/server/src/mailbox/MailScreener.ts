import {
  CommandId,
  type ComposerAction,
  type IsoDateTime,
  type MailContent,
  type MailId,
  mailIsMoney,
  type MailKind,
  type MailOrigin,
  type MailSender,
  MessageId,
  type OpenMailQuestion,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { screenerChatOf } from "./mailScreenerChat.ts";
import { mailScreenerMessage } from "./mailScreenerMessage.ts";

export const isScreened = (
  mail: Pick<MailContent, "kind" | "amount">,
  origin: MailSender["origin"],
) =>
  !mailIsMoney(mail) &&
  origin !== "t3" &&
  (origin === "external" || mail.kind === "decision" || mail.kind === "gallery");

export interface OpenMail {
  readonly id: MailId;
  readonly kind: MailKind;
  readonly title: string;
  readonly questions: ReadonlyArray<OpenMailQuestion>;
  readonly origin: MailOrigin;
  readonly arrivedAt: IsoDateTime;
  readonly bundle?: string;
}

export interface MailToScreen extends OpenMail {
  readonly body: string;
  readonly actions: ReadonlyArray<Pick<ComposerAction, "label" | "says">>;
  readonly combined: ReadonlyArray<string>;
  readonly documents: ReadonlyArray<string>;
  readonly cards: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  readonly risk?: string;
}

export interface MailToWake {
  readonly mail: MailToScreen;
  readonly open: ReadonlyArray<OpenMail>;
}

export class MailScreener extends Context.Service<
  MailScreener,
  { readonly wake: (input: MailToWake) => Effect.Effect<boolean> }
>()("t3/mailbox/MailScreener") {}

const canScreen = (thread: OrchestrationV2ThreadShell | null) =>
  thread !== null &&
  thread.deletedAt === null &&
  thread.handoff?.state !== "departing" &&
  thread.handoff?.state !== "departed";

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const wake = Effect.fn("MailScreener.wake")(
    function* (input: MailToWake) {
      const { mailbox } = yield* settings.getSettings;
      const policyThreadId = mailbox.screenerThreadId;
      if (policyThreadId === null) return false;
      if (!canScreen(yield* threads.getThreadShell(policyThreadId))) return false;
      const { id, title } = input.mail;
      const chat = screenerChatOf(id);
      yield* threads.dispatch({
        type: "thread.fork",
        commandId: CommandId.make(`server:${chat}:fork`),
        sourceThreadId: policyThreadId,
        targetThreadId: chat,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        title: `Mail: ${title}`,
        createdBy: "agent",
        creationSource: "server",
      });
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${chat}:mail`),
        messageId: MessageId.make(`message:${chat}`),
        threadId: chat,
        createdBy: "agent",
        creationSource: "server",
        text: mailScreenerMessage(input),
        attachments: [],
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: `Mail to screen: ${title}`,
        },
        dispatchMode: { type: "queue_after_active" },
      });
      return true;
    },
    (waking, { mail }) =>
      waking.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(
                "a mail goes to the user unscreened: the screener can't be woken",
                { mailId: mail.id },
                cause,
              ).pipe(Effect.as(false)),
        ),
      ),
  );

  return MailScreener.of({ wake });
});

export const layer = Layer.effect(MailScreener, make);
