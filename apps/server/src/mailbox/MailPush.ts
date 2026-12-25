import {
  type MailboxError,
  MailboxNotAvailableError,
  type MailId,
  type MailKind,
  type MailPushKey,
  type MailPushSubscription,
  type MailPushUnsubscribeInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface MailNotice {
  readonly mailId: MailId;
  readonly kind: MailKind;
  readonly title: string;
  readonly message: string;
  readonly openCount: number;
}

export class MailPush extends Context.Service<
  MailPush,
  {
    readonly notify: (notice: MailNotice) => Effect.Effect<{ readonly reached: number }>;
    readonly key: Effect.Effect<MailPushKey, MailboxError>;
    readonly subscribe: (input: MailPushSubscription) => Effect.Effect<void, MailboxError>;
    readonly unsubscribe: (input: MailPushUnsubscribeInput) => Effect.Effect<void, MailboxError>;
  }
>()("t3/mailbox/MailPush") {}

const notAvailable = (operation: string) => () =>
  Effect.fail(new MailboxNotAvailableError({ operation }));

export const layer = Layer.succeed(MailPush, {
  notify: Effect.fn("MailPush.notify")(() => Effect.succeed({ reached: 0 })),
  key: notAvailable("push.key")(),
  subscribe: notAvailable("push.subscribe"),
  unsubscribe: notAvailable("push.unsubscribe"),
});
