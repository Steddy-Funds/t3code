import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Toast } from "../../components/ui/Toast";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { mailReturnTime } from "./MailDelay";
import { heldItemsOf, type UndoableMail, undoMail, useNewestHeldMail } from "./mailSend";

export function useUndoMail() {
  const gt = useGT();
  const m = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const [undoing, setUndoing] = useState(false);

  const undo = async (held: UndoableMail) => {
    if (undoing) return;
    setUndoing(true);
    const problem = await undoMail(held);
    setUndoing(false);
    if (problem !== null) {
      Dialog.alert(gt`Couldn't undo`, m(problem));
      return;
    }
    selectDetail({
      name: "Mail",
      params: { environmentId: String(held.environmentId), mailId: String(held.mailId) },
    });
  };

  return { undoing, undo };
}

export function MailUndoNotice(props: { readonly openMailKey: string | null }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const held = useNewestHeldMail(props.openMailKey);
  const { undoing, undo } = useUndoMail();
  if (held === null) return null;
  const count = heldItemsOf(held).length;
  const label =
    held.kind === "reply"
      ? (held.label ?? (count === 1 ? held.reply.action?.label : undefined))
      : undefined;
  const message =
    held.kind === "delay"
      ? gt`Put off until ${{ when: mailReturnTime(held.until, locale) }}`
      : held.kind === "done"
        ? count > 1
          ? gt`Done (${{ count }})`
          : gt({ context: "the mail was closed" })`Done`
        : count > 1
          ? label != null
            ? gt`Sent "${{ label }}"`
            : gt`Sent to ${{ count }} mails`
          : label != null
            ? gt`Sent "${{ label }}"`
            : gt({ context: "the reply went" })`Sent`;
  return (
    <Toast
      message={message}
      singleLine={held.kind !== "delay"}
      busy={undoing}
      leading={
        <SymbolView
          name={held.kind === "delay" ? "clock" : "arrow.uturn.backward"}
          size={16}
          tintColorClassName="accent-icon-muted"
        />
      }
      action={{
        label: gt`Undo`,
        onPress: () => void undo(held),
      }}
    />
  );
}
