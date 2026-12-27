import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { noticeDroppedTyping } from "../lib/typingPlace";
import { toastManager } from "./ui/toast";

export function startDroppedTypingNotice(m: MessageResolver): () => void {
  let toastId: ReturnType<typeof toastManager.add> | undefined;
  return noticeDroppedTyping((isDropping) => {
    if (toastId !== undefined) toastManager.close(toastId);
    toastId = isDropping
      ? toastManager.add({ type: "info", title: m(msg("Click where you want to type")) })
      : undefined;
  });
}
