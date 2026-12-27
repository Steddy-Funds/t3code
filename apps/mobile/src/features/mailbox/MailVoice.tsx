import { createContext, use, type ReactNode } from "react";

import {
  useIsVoiceSendPendingForGroup,
  useVoiceInputOfferedForGroup,
} from "../voice-input/VoiceInputProvider";

interface MailVoiceContextValue {
  readonly group: string;
  readonly isOffered: boolean;
  readonly sendPending: boolean;
}

const MailVoiceContext = createContext<MailVoiceContextValue | null>(null);

export function MailVoiceProvider(props: { readonly group: string; readonly children: ReactNode }) {
  const isOffered = useVoiceInputOfferedForGroup(props.group);
  const sendPending = useIsVoiceSendPendingForGroup(props.group);
  return (
    <MailVoiceContext value={{ group: props.group, isOffered, sendPending }}>
      {props.children}
    </MailVoiceContext>
  );
}

export const useMailVoice = (): MailVoiceContextValue | null => use(MailVoiceContext);
