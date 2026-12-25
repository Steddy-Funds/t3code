import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Toast } from "../../components/ui/Toast";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { mailReturnTime } from "./MailDelay";
import { type UndoableMail, undoMail, useNewestHeldMail } from "./mailSend";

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

export function MailUndoNotice(props: { readonly bottom?: number }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const held = useNewestHeldMail();
  const { undoing, undo } = useUndoMail();
  if (held === null) return null;
  const label = held.kind === "reply" ? held.reply.action?.label : undefined;
  const message =
    held.kind === "delay"
      ? gt`Put off until ${{ when: mailReturnTime(held.until, locale) }}`
      : held.kind === "done"
        ? gt({ context: "the mail was closed" })`Done`
        : label === undefined
          ? gt({ context: "the reply went" })`Sent`
          : gt`Sent "${{ label }}"`;
  const toast = (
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
  if (props.bottom === undefined) return toast;
  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-x-4 z-50"
      style={{ bottom: props.bottom }}
    >
      {toast}
    </View>
  );
}
