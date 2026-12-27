import { createContext, use, type ReactNode } from "react";

import {
  useIsVoiceSendPendingForGroup,
  useVoiceInputOfferedForGroup,
} from "../voice-input/VoiceInputProvider";

export const MAIL_DICTATION_ENABLED = true;

export const MailDictationEnabledContext = createContext<boolean | null>(null);

export const useIsMailDictationEnabled = (): boolean =>
  use(MailDictationEnabledContext) ?? MAIL_DICTATION_ENABLED;

interface MailVoiceContextValue {
  readonly group: string;
  readonly isOffered: boolean;
  readonly sendPending: boolean;
}

const MailVoiceContext = createContext<MailVoiceContextValue | null>(null);

export function MailVoiceProvider(props: { readonly group: string; readonly children: ReactNode }) {
  const dictationEnabled = useIsMailDictationEnabled();
  const isOffered = useVoiceInputOfferedForGroup(props.group) && dictationEnabled;
  const sendPending = useIsVoiceSendPendingForGroup(props.group);
  return (
    <MailVoiceContext value={{ group: props.group, isOffered, sendPending }}>
      {props.children}
    </MailVoiceContext>
  );
}

export const useMailVoice = (): MailVoiceContextValue | null => use(MailVoiceContext);
