import type {
  IsoDateTime,
  MailId,
  MailKind,
  MailOrigin,
  MailSender,
  OpenMailQuestion,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type ScreenedKind = Exclude<MailKind, "money">;

export const screenedKind = ({
  kind,
  origin,
}: {
  readonly kind: MailKind;
  readonly origin: MailSender["origin"];
}): ScreenedKind | null => {
  if (kind === "money" || origin === "t3") return null;
  return origin === "external" || kind === "decision" || kind === "gallery" ? kind : null;
};

export interface MailToScreen {
  readonly id: MailId;
  readonly kind: ScreenedKind;
  readonly title: string;
  readonly body: string;
  readonly questions: ReadonlyArray<OpenMailQuestion>;
  readonly origin: MailOrigin;
  readonly sentAt: IsoDateTime;
}

export class MailScreener extends Context.Service<
  MailScreener,
  {
    readonly wake: (input: {
      readonly mail: MailToScreen;
      readonly open: ReadonlyArray<Omit<MailToScreen, "body">>;
    }) => Effect.Effect<ThreadId | null>;
  }
>()("t3/mailbox/MailScreener") {}

export const layer = Layer.succeed(MailScreener, {
  wake: Effect.fn("MailScreener.wake")(() => Effect.succeed(null)),
});
