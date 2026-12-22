import { useAtomValue } from "@effect/atom-react";
import {
  computeFailureCopy,
  computeProviderName,
  computeShortName,
  computeStateLabel,
  computeWithheldLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { computeEnvironment, useThreadCompute } from "../../state/compute";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";

/** Above the composer: the sandbox this thread runs in, and nothing on any other thread. */
export function ThreadSandboxBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <BoundSandbox threadRef={threadRef} binding={status.binding} name={status.targetName} />
  ) : null;
}

function BoundSandbox({
  threadRef,
  binding,
  name,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly binding: ComputeBinding;
  readonly name: ComputeBindingStatus["targetName"];
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const linked = useLinkedEnvironments(threadRef.environmentId);
  const connected = useAtomValue(environmentIdentitiesAtom);
  const host =
    connected.find(({ environmentId }) => environmentId === binding.environmentId)?.label ??
    linked.get(binding.environmentId) ??
    gt`Another machine`;
  const sandbox = name ? computeShortName(name) : gt`Sandbox`;
  const state = computeStateLabel(binding.state, m);
  const attention = binding.state !== "bound" || binding.failure !== undefined;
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
      {expanded ? (
        <SandboxDetails threadRef={threadRef} binding={binding} name={name} host={host} />
      ) : null}
    </View>
  );
}

function SandboxDetails({
  threadRef: { environmentId, threadId },
  binding,
  name,
  host,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly binding: ComputeBinding;
  readonly name: ComputeBindingStatus["targetName"];
  readonly host: string;
}) {
  const m = useMessages();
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
        {computeProviderName(binding.provider, m)} · {host}
      </Text>
      {binding.roots.map((root) => (
        <Text key={root} className="font-mono text-xs text-foreground-muted">
          {root}
        </Text>
      ))}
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
