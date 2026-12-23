import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  computeFilesNote,
  computeFilesRevision,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useOpenThreadSandboxed, useThreadCompute } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";

/** Open until the thread's last files or changes screen closes. */
const hostCopyAtom = Atom.family((threadKey: string) =>
  Atom.make(false).pipe(Atom.withLabel(`nitro-compute:host-copy:${threadKey}`)),
);

export interface SandboxScreenProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  /** The way to this machine's own files. */
  readonly hostCopy: { readonly label: string; readonly open: () => void };
}

/** What the sandbox's files are read under: the thread's last change, and where they are. */
export const useSandboxFilesRevision = ({ threadRef, status }: SandboxScreenProps) =>
  computeFilesRevision(
    useAtomValue(environmentThreadDetails.workspaceMutationIdAtom(threadRef)) ?? null,
    status,
  );

/** The bar of a sandbox's files or changes, which says until when they go. */
export function SandboxBar({
  status,
  hostCopy,
  title,
  about,
  source,
}: SandboxScreenProps & {
  readonly title: string;
  /** Before the time of the last save, such as the folder's name. */
  readonly about: string;
  readonly source: { readonly savedAtMs?: number } | null;
}) {
  const m = useMessages();
  const note = source && computeFilesNote(source, status, savedAtLabel, m);
  const subtitle = [about, note].filter(Boolean).join(" · ");
  return (
    <NavigationBar
      title={{ text: title, ...(subtitle ? { subtitle } : {}) }}
      menu={{
        title: m(msg("File actions")),
        items: [
          {
            id: "host-copy",
            title: hostCopy.label,
            icon: "laptopcomputer",
            onPress: hostCopy.open,
          },
        ],
      }}
    />
  );
}

/** In place of a sandbox's files that can't be read. */
export function SandboxUnreadable({
  hostCopy,
  detail,
  onRetry,
}: SandboxScreenProps & { readonly detail: string; readonly onRetry: () => void }) {
  const m = useMessages();
  return (
    <View>
      <ListMessage
        icon="exclamationmark.triangle"
        title={m(msg("Files unavailable"))}
        detail={detail}
        actionLabel={m(msg("Try again"))}
        onAction={onRetry}
      />
      <TextButton label={hostCopy.label} onPress={hostCopy.open} />
    </View>
  );
}

/** apps/mobile's HostCopyNotice, under this machine's own files. */
function HostCopyNotice({
  machine,
  onHide,
}: {
  readonly machine: string;
  readonly onHide: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("left", "right", "bottom");
  return (
    <View style={{ background: theme.card }}>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: insets.left + 16,
          paddingRight: insets.right + 16,
          paddingBottom: insets.bottom,
        }}
      >
        <View layout={{ flex: 1 }}>
          <Text fontSize={13} lineHeight={18} color={theme.foreground} numberOfLines={0}>
            {m(msg`These are ${{ machine }}’s files. This thread’s are in its sandbox.`)}
          </Text>
        </View>
        <TextButton label={m(msg("Hide"))} onPress={onHide} />
      </View>
    </View>
  );
}

/**
 * apps/mobile's behindSandbox: in place of a sandboxed thread's files here, `renderSandbox` shows those
 * in its sandbox until a tap opens this machine's.
 */
export function BehindSandbox({
  threadRef,
  title,
  renderSandbox,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly renderSandbox: (screen: SandboxScreenProps) => ReactNode;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const sandboxed = useOpenThreadSandboxed(threadRef);
  const status = useThreadCompute(threadRef);
  const [shown, setShown] = useAtom(hostCopyAtom(scopedThreadKey(threadRef)));
  const machine =
    useAtomValue(environmentPresentations.presentationAtom(threadRef.environmentId))?.entry.target
      .label ?? m(msg("This machine"));
  if (!sandboxed) return children;
  if (shown)
    return (
      <View layout={{ flex: 1 }}>
        <View layout={{ flex: 1 }}>{children}</View>
        <HostCopyNotice machine={machine} onHide={() => setShown(false)} />
      </View>
    );
  const hostCopy = { label: m(msg`Open ${{ machine }}’s copy`), open: () => setShown(true) };
  // While it is being made, the sandbox has nothing to show.
  if (status?.binding)
    return renderSandbox({ threadRef, status, binding: status.binding, hostCopy });
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: title }} />
      <ListMessage
        icon="shippingbox"
        title={m(msg("This thread’s files are in its sandbox."))}
        detail={m(msg`${{ machine }}’s copy doesn’t have its changes.`)}
      />
      <TextButton label={hostCopy.label} onPress={hostCopy.open} />
    </View>
  );
}
