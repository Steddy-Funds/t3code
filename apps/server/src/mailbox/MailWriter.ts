import type { MailId, MailKind, MailWritten, OpenMailQuestion } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface MailToWrite {
  readonly id: MailId;
  readonly kind: MailKind;
  readonly title: string;
  readonly body: string;
  readonly questions: ReadonlyArray<OpenMailQuestion>;
}

export class MailWriter extends Context.Service<
  MailWriter,
  { readonly write: (mail: MailToWrite) => Effect.Effect<MailWritten | null> }
>()("t3/mailbox/MailWriter") {}

export const layer = Layer.succeed(MailWriter, {
  write: Effect.fn("MailWriter.write")(() => Effect.succeed(null)),
});
