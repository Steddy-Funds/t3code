import { useMessages } from "gt-react";
import { useRef } from "react";

import { glintTriggerAction } from "../../lib/glint";
import { requestCustomSnooze, type SnoozeChoice } from "../customSnoozeDialogStore";

/**
 * With Glint's native dialogs on, a snooze button opens the Time from now dial instead of its menu.
 * `opensMenu` keeps the menu for a thread that woke, because Dismiss is in it.
 */
export function useGlintSnoozeTrigger(input: {
  readonly opensMenu: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSnooze: (choice: SnoozeChoice) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const m = useMessages();
  const requestSnooze = async () => {
    const choice = await requestCustomSnooze({ anchor: triggerRef.current, m });
    if (choice) input.onSnooze(choice);
  };
  const onOpenChange = (open: boolean) => {
    const action = open && !input.opensMenu ? glintTriggerAction(triggerRef.current) : "web";
    if (action === "web") input.onOpenChange(open);
    else if (action === "native") void requestSnooze();
  };
  return { triggerRef, onOpenChange, requestSnooze };
}
