import { useAtomValue } from "@effect/atom-react";
import { createContext, type ReactNode, use } from "react";

import { shortcutLabelForCommand } from "~/keybindings";
import { useVoiceInputOffered } from "~/speech/useEnvironmentSpeechInput";
import { primaryServerKeybindingsAtom } from "~/state/server";

interface MailVoice {
  readonly group: string;
  readonly isOffered: boolean;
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
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.dictation", {
    context: { terminalFocus: false, terminalOpen: false },
  });
  return (
    <MailVoiceContext value={{ group, isOffered, shortcutLabel }}>{children}</MailVoiceContext>
  );
}
