import type { ComponentProps } from "react";

import { AssistantCitationSource } from "./AssistantCitationSource";
import { CurrentMessageIdContext } from "./threadDocContext";

/** A message's citation source, which also places its doc fences among the thread's versions. */
export function MessageCitationSource(props: ComponentProps<typeof AssistantCitationSource>) {
  return (
    <CurrentMessageIdContext value={props.messageId}>
      <AssistantCitationSource {...props} />
    </CurrentMessageIdContext>
  );
}
