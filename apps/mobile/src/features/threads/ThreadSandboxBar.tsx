import { useAtomValue } from "@effect/atom-react";
import {
  computeConnectionNote,
  computeEndReason,
  computeFailureCopy,
  computeNeedsAttention,
  computeProviderName,
  computeSharedLabel,
  computeShortName,
  computeStateLabel,
  computeTimeLeft,
  computeWithheldLabel,
  NO_SANDBOX_SKILLS,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { computeEnvironment, useThreadCompute } from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";

/** Above the composer: the sandbox this thread runs in, and nothing on any other thread. */
export function ThreadSandboxBar({
  threadRef,
  startShown,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The card of a sandbox start says what happens, so this doesn't. */
  readonly startShown: boolean;
}) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <BoundSandbox
      threadRef={threadRef}
      startShown={startShown}
      status={status}
      binding={status.binding}
    />
  ) : null;
}

function BoundSandbox({
  threadRef,
  startShown,
  status,
  binding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly startShown: boolean;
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
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const attention = computeNeedsAttention(binding, status) || left?.soon === true;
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
          {sandbox} · {left?.soon ? left.label : state}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      {startShown ? null : <SandboxNote status={status} binding={binding} />}
      {expanded ? (
        <SandboxDetails
          threadRef={threadRef}
          status={status}
          binding={binding}
          host={host}
          timeLeft={left?.label ?? null}
        />
      ) : null}
    </View>
  );
}

/** What happened to a sandbox that is not ready, and what is saved of it. */
function SandboxNote({
  status,
  binding,
}: {
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}) {
  const { connection, continues = false } = status;
  const m = useMessages();
  const lost = connection === "stopped" || connection === "unreachable";
  const note = computeConnectionNote(binding, status, savedAtLabel, m);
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
  timeLeft,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly host: string;
  readonly timeLeft: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targetName: name, connection, ended, savedAtMs, sharedWith = [] } = status;
  const reason = ended ? computeEndReason(ended, savedAtLabel, m) : null;
  const [other] = sharedWith;
  const sharer = useThreadShell(other ? { environmentId, threadId: other } : null);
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
      {timeLeft ? <Text className="text-xs text-foreground-muted">{timeLeft}</Text> : null}
      {connection === "ready" && savedAtMs !== undefined ? (
        <Text className="text-xs text-foreground-muted">
          {gt`Files saved ${{ time: savedAtLabel(savedAtMs) }}`}
        </Text>
      ) : null}
      {other ? (
        <Text className="text-xs text-foreground-muted">
          {computeSharedLabel(sharedWith.length, sharer?.title, m)}
        </Text>
      ) : null}
      {reason ? <Text className="text-xs text-foreground-muted">{reason}</Text> : null}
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
