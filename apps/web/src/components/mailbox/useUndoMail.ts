import type { MailId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";

import { toastManager } from "../ui/toast";
import { type HeldMail, undoMail } from "./mailSend";

export function useUndoMail(options?: {
  readonly onUndone?: ((mailId: MailId) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [undoing, setUndoing] = useState(false);
  const undo = async (held: Omit<HeldMail, "undoUntil">) => {
    setUndoing(true);
    const problem = await undoMail(held);
    setUndoing(false);
    if (problem === null) {
      if (options?.onUndone !== undefined) {
        options.onUndone(held.mailId);
        return;
      }
      requestWorkspaceFocus({ area: "mailbox" });
      void navigate({ to: "/mailbox/$mailId", params: { mailId: held.mailId } });
      return;
    }
    toastManager.add({ type: "error", title: gt`Not undone`, description: m(problem) });
  };
  return { undoing, undo };
}
