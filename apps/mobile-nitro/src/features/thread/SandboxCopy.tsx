import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useOpenThreadSandboxed } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";

/** Open until the thread's last files or changes screen closes. */
const hostCopyAtom = Atom.family((threadKey: string) =>
  Atom.make(false).pipe(Atom.withLabel(`nitro-compute:host-copy:${threadKey}`)),
);

/** apps/mobile's behindSandbox: a sandboxed thread's files here open only after a tap. */
export function BehindSandbox({
  threadRef,
  title,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const sandboxed = useOpenThreadSandboxed(threadRef);
  const [shown, setShown] = useAtom(hostCopyAtom(scopedThreadKey(threadRef)));
  const machine =
    useAtomValue(environmentPresentations.presentationAtom(threadRef.environmentId))?.entry.target
      .label ?? m(msg("This machine"));
  if (!sandboxed || shown) return children;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: title }} />
      <ListMessage
        icon="shippingbox"
        title={m(msg("This thread’s files are in its sandbox."))}
        detail={m(msg`${{ machine }}’s copy doesn’t have its changes.`)}
      />
      <TextButton label={m(msg`Open ${{ machine }}’s copy`)} onPress={() => setShown(true)} />
    </View>
  );
}
