import { useAtomValue } from "@effect/atom-react";
import { createContext, type ReactNode, use } from "react";

import { shortcutLabelForCommand } from "~/keybindings";
import { useVoiceInputOffered } from "~/speech/useEnvironmentSpeechInput";
import { useIsVoiceSendPending } from "~/speech/voiceInputSession";
import { primaryServerKeybindingsAtom } from "~/state/server";

interface MailVoice {
  readonly group: string;
  readonly isOffered: boolean;
  readonly sendPending: boolean;
  readonly shortcutLabel: string | null;
}

const MailVoiceContext = createContext<MailVoice | null>(null);

export const useMailVoice = (): MailVoice | null => use(MailVoiceContext);

export function MailVoiceProvider({
  group,
  children,
}: {
  readonly group: string;
  readonly children: ReactNode;
}) {
  const isOffered = useVoiceInputOffered(group);
  const sendPending = useIsVoiceSendPending(group);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.dictation", {
    context: { terminalFocus: false, terminalOpen: false },
  });
  return (
    <MailVoiceContext value={{ group, isOffered, sendPending, shortcutLabel }}>
      {children}
    </MailVoiceContext>
  );
}
