import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";

import { toastManager } from "../ui/toast";
import { type HeldMail, undoMail } from "./mailSend";

export function useUndoMail() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [undoing, setUndoing] = useState(false);
  const undo = async (held: Omit<HeldMail, "undoUntil">) => {
    setUndoing(true);
    const problem = await undoMail(held);
    setUndoing(false);
    if (problem === null) {
      requestWorkspaceFocus({ area: "mailbox" });
      void navigate({ to: "/mailbox/$mailId", params: { mailId: held.mailId } });
      return;
    }
    toastManager.add({ type: "error", title: gt`Not undone`, description: m(problem) });
  };
  return { undoing, undo };
}
