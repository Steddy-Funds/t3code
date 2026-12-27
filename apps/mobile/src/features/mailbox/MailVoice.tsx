import { createContext, use, type ReactNode } from "react";

import { useVoiceInputOfferedForGroup } from "../voice-input/VoiceInputProvider";

interface MailVoiceContextValue {
  readonly group: string;
  readonly isOffered: boolean;
}

const MailVoiceContext = createContext<MailVoiceContextValue | null>(null);

export function MailVoiceProvider(props: { readonly group: string; readonly children: ReactNode }) {
  const isOffered = useVoiceInputOfferedForGroup(props.group);
  return (
    <MailVoiceContext value={{ group: props.group, isOffered }}>{props.children}</MailVoiceContext>
  );
}

export const useMailVoice = (): MailVoiceContextValue | null => use(MailVoiceContext);
