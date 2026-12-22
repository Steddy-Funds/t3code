import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  computeConnectionNote,
  computeFailureCopy,
  computeNeedsAttention,
  computeProviderName,
  computeShortName,
  computeStateLabel,
  computeStopReason,
  computeWithheldLabel,
  NO_SANDBOX_SKILLS,
} from "@t3tools/client-runtime/state/compute";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { computeEnvironment, savedAtLabel, useThreadCompute } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** apps/mobile's ThreadSandboxBar: the sandbox this thread runs in, and nothing on other threads. */
export function ThreadSandboxBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <BoundSandbox threadRef={threadRef} status={status} binding={status.binding} />
  ) : null;
}

/** The machine a sandbox runs on, which this app need not be connected to. */
function useHostLabel(environmentId: EnvironmentId, host: EnvironmentId): string | undefined {
  const connected = useAtomValue(environmentPresentations.presentationAtom(host))?.entry.target
    .label;
  const offered = offersLinkedEnvironments(
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
  );
  const names = useOptionalAtomValue(
    connected === undefined && offered
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const links = names === null ? null : AsyncResult.getOrElse(names, () => null);
  return connected ?? links?.links.find((link) => link.environmentId === host)?.label;
}

function BoundSandbox({
  threadRef,
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const name = status.targetName;
  const connection = status.connection;
  const attention = computeNeedsAttention(binding, status);
  return (
    <View layout={{ gap: 4, paddingLeft: 4, paddingRight: 4, paddingBottom: 4 }}>
      <Pressable
        onPress={() => setExpanded((current) => !current)}
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28 }}
      >
        <Icon
          name="server.rack"
          size={12}
          color={attention ? theme.warningForeground : theme.muted}
        />
        <Text
          fontSize={12}
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {`${name ? computeShortName(name) : m(msg("Sandbox"))} · ${computeStateLabel(binding, connection, m)}`}
        </Text>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={10} color={theme.muted} />
      </Pressable>
      <SandboxNote threadRef={threadRef} status={status} binding={binding} />
      {expanded ? <SandboxDetails threadRef={threadRef} status={status} binding={binding} /> : null}
    </View>
  );
}

/** What happened to a sandbox that is not ready, and what is saved of it. */
function SandboxNote({
  threadRef: { environmentId, threadId },
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const { connection, continues = false } = status;
  const theme = useTheme();
  const m = useMessages();
  const digest = binding.snapshotDigest;
  const lost = connection === "stopped" || connection === "unreachable";
  const snapshot = useOptionalAtomValue(
    digest === null || !lost
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  const page = snapshot === null ? null : AsyncResult.getOrElse(snapshot, () => null);
  const note = computeConnectionNote(
    binding,
    status,
    page && savedAtLabel(page.snapshot.verifiedAtMs),
    m,
  );
  return note ? (
    <View layout={{ gap: 2, paddingLeft: 20 }}>
      <Detail color={theme.foreground}>{note.title}</Detail>
      <Detail color={theme.muted}>{note.detail}</Detail>
      {lost && !continues ? (
        <Detail color={theme.muted}>
          {m(msg("To go on, move or return the thread in T3 Code on the web or desktop."))}
        </Detail>
      ) : null}
    </View>
  ) : null;
}

function SandboxDetails({
  threadRef: { environmentId, threadId },
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { targetName: name, stoppedByT3 } = status;
  const host = useHostLabel(environmentId, binding.environmentId) ?? m(msg("Another machine"));
  const digest = binding.snapshotDigest;
  const snapshot = useOptionalAtomValue(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  const page = snapshot === null ? null : AsyncResult.getOrElse(snapshot, () => null);
  return (
    <View layout={{ gap: 4, paddingLeft: 20 }}>
      {name ? <Detail color={theme.muted}>{name}</Detail> : null}
      <Detail
        color={theme.muted}
      >{`${computeProviderName(binding.provider, m, status.adapterName)} · ${host}`}</Detail>
      {binding.roots.map((root) => (
        <Detail key={root} color={theme.muted}>
          {root}
        </Detail>
      ))}
      {stoppedByT3 ? (
        <Detail color={theme.muted}>
          {computeStopReason(stoppedByT3, savedAtLabel(stoppedByT3.atMs), m)}
        </Detail>
      ) : null}
      {binding.state === "bound" && binding.skillDigest === null ? (
        <Detail color={theme.muted}>{m(NO_SANDBOX_SKILLS)}</Detail>
      ) : null}
      {binding.failure ? (
        <Detail color={theme.danger}>{computeFailureCopy(binding.failure, m)}</Detail>
      ) : null}
      {page && page.snapshot.withheldCount > 0 ? (
        <Detail color={theme.warningForeground}>
          {computeWithheldLabel(
            page.snapshot.withheldCount,
            page.withheld.map(({ path }) => path),
            m,
          )}
        </Detail>
      ) : null}
      <Detail color={theme.muted}>{m(msg("Change this in T3 Code on the web or desktop."))}</Detail>
    </View>
  );
}

function Detail(props: { readonly color: ColorValue; readonly children: string }) {
  return (
    <Text fontSize={12} color={props.color} numberOfLines={0}>
      {props.children}
    </Text>
  );
}
