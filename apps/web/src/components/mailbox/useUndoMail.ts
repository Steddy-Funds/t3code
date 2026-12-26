import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";

import { toastManager } from "../ui/toast";
import { type UndoableMail, undoMail } from "./mailSend";

export function useUndoMail() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [undoing, setUndoing] = useState(false);
  const undo = async (held: UndoableMail) => {
    setUndoing(true);
    const result = await undoMail(held);
    setUndoing(false);
    if (result.state === "undone") {
      requestWorkspaceFocus({ area: "mailbox" });
      void navigate({ to: "/mailbox/$mailId", params: { mailId: held.mailId } });
      return;
    }
    if (result.state === "busy") return;
    if (result.state === "unclear") {
      toastManager.add({
        type: "warning",
        title: gt`Lost the connection`,
        description: gt`This may already be undone. The list updates once you're back online.`,
      });
      return;
    }
    toastManager.add({ type: "error", title: gt`Not undone`, description: m(result.why) });
  };
  return { undoing, undo };
}
