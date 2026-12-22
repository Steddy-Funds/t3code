import { useAtomValue } from "@effect/atom-react";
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
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { computeEnvironment, savedAtLabel, useThreadCompute } from "../../state/compute";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";

/** Above the composer: the sandbox this thread runs in, and nothing on any other thread. */
export function ThreadSandboxBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <BoundSandbox threadRef={threadRef} status={status} binding={status.binding} />
  ) : null;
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
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const name = status.targetName;
  const connection = status.connection;
  const linked = useLinkedEnvironments(threadRef.environmentId);
  const connected = useAtomValue(environmentIdentitiesAtom);
  const host =
    connected.find(({ environmentId }) => environmentId === binding.environmentId)?.label ??
    linked.get(binding.environmentId) ??
    gt`Another machine`;
  const sandbox = name ? computeShortName(name) : gt`Sandbox`;
  const state = computeStateLabel(binding, connection, m);
  const attention = computeNeedsAttention(binding, status);
  return (
    <View className="px-4 pb-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt`Runs in a sandbox: ${{ sandbox }}, ${{ state }}`}
        className="flex-row items-center gap-2 py-1 active:opacity-70"
        onPress={() => setExpanded((current) => !current)}
      >
        <SymbolView
          name="server.rack"
          size={12}
          tintColorClassName={attention ? "accent-warning-foreground" : "accent-foreground-muted"}
        />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {sandbox} · {state}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      <SandboxNote threadRef={threadRef} status={status} binding={binding} />
      {expanded ? (
        <SandboxDetails threadRef={threadRef} status={status} binding={binding} host={host} />
      ) : null}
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
  const m = useMessages();
  const digest = binding.snapshotDigest;
  const lost = connection === "stopped" || connection === "unreachable";
  const { data: page } = useEnvironmentQuery(
    digest === null || !lost
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  const note = computeConnectionNote(
    binding,
    status,
    page && savedAtLabel(page.snapshot.verifiedAtMs),
    m,
  );
  return note ? (
    <View accessibilityLiveRegion="polite" className="gap-0.5 pl-5 pb-1">
      <Text className="text-xs text-foreground">{note.title}</Text>
      <Text className="text-xs text-foreground-muted">{note.detail}</Text>
      {lost && !continues ? (
        <Text className="text-xs text-foreground-muted">
          <T>To go on, move or return the thread in T3 Code on the web or desktop.</T>
        </Text>
      ) : null}
    </View>
  ) : null;
}

function SandboxDetails({
  threadRef: { environmentId, threadId },
  status,
  binding,
  host,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly host: string;
}) {
  const m = useMessages();
  const { targetName: name, stoppedByT3 } = status;
  const digest = binding.snapshotDigest;
  const { data: page } = useEnvironmentQuery(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  return (
    <View className="gap-1 pl-5">
      {name ? <Text className="text-xs text-foreground-muted">{name}</Text> : null}
      <Text className="text-xs text-foreground-muted">
        {computeProviderName(binding.provider, m, status.adapterName)} · {host}
      </Text>
      {binding.roots.map((root) => (
        <Text key={root} className="font-mono text-xs text-foreground-muted">
          {root}
        </Text>
      ))}
      {stoppedByT3 ? (
        <Text className="text-xs text-foreground-muted">
          {computeStopReason(stoppedByT3, savedAtLabel(stoppedByT3.atMs), m)}
        </Text>
      ) : null}
      {binding.state === "bound" && binding.skillDigest === null ? (
        <Text className="text-xs text-foreground-muted">{m(NO_SANDBOX_SKILLS)}</Text>
      ) : null}
      {binding.failure ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
          {computeFailureCopy(binding.failure, m)}
        </Text>
      ) : null}
      {page && page.snapshot.withheldCount > 0 ? (
        <Text className="text-xs text-warning-foreground">
          {computeWithheldLabel(
            page.snapshot.withheldCount,
            page.withheld.map(({ path }) => path),
            m,
          )}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        <T>Change this in T3 Code on the web or desktop.</T>
      </Text>
    </View>
  );
}
