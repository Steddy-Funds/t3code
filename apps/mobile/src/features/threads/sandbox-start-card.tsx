import { useAtomValue } from "@effect/atom-react";
import {
  computeActivityLabel,
  computeAdministratorLabel,
  computeRoomTakers,
  computeSizeLabel,
  computeUsedUpLabel,
  sandboxReadyLabel,
  sandboxStageDetail,
  sandboxStageLabel,
  sandboxStartCopy,
} from "@t3tools/client-runtime/state/compute-start";
import { computeShortName } from "@t3tools/client-runtime/state/compute";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  ComputeInventoryItem,
  ComputeSandboxStart,
  ComputeStartPlace,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { computeEnvironment, savedAtLabel } from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import {
  setupElapsed,
  SetupHeaderLabel,
  StageRow,
  type WorktreeSetupCardProps,
} from "./worktree-setup-card";

const SHOWN_SANDBOXES = 3;

/** Under the message that waits for it: the sandbox being made, or why there is none. */
export function SandboxStartCard({
  snapshot,
  sandbox,
  environmentId,
  onCancel,
  onStartAgain,
}: WorktreeSetupCardProps & { readonly sandbox: ComputeSandboxStart }) {
  const gt = useGT();
  const m = useMessages();
  const running = snapshot.phase === "running";
  const now = useVisibleSecondClock(running);
  const [busy, setBusy] = useState(false);
  const connected = useAtomValue(environmentIdentitiesAtom);
  const machine =
    connected.find((candidate) => candidate.environmentId === environmentId)?.label ??
    gt`This machine`;
  const shell = useThreadShell({ environmentId, threadId: snapshot.threadId });
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    ({ instanceId }) => instanceId === shell?.modelSelection.instanceId,
  );
  const admin = useAtomValue(computeEnvironment.adminAtom(environmentId));
  const { title, line, command, fix, canRetry } = sandboxStartCopy(
    { ...snapshot, sandbox },
    {
      machine,
      agent: provider ? resolveProviderInstanceDisplayName(provider) : gt`This agent`,
      runtimeMode: shell?.runtimeMode ?? "full-access",
    },
    m,
  );
  const { problem, restoredAtMs } = sandbox;
  const noRoom = problem?.reason === "no_room";
  const failed = snapshot.phase === "failed";
  const startAgain = (place?: ComputeStartPlace) => {
    setBusy(true);
    void onStartAgain?.(place).finally(() => setBusy(false));
  };
  return (
    <View accessibilityLabel={gt`Sandbox setup`} className="py-1">
      <View className="min-h-11 flex-row items-center gap-2 border-b border-border px-1">
        <SetupHeaderLabel
          label={
            snapshot.phase === "done"
              ? sandboxReadyLabel(restoredAtMs === undefined ? null : savedAtLabel(restoredAtMs), m)
              : title
          }
          active={running}
          failed={failed}
        />
        <Text
          className="text-2xs text-foreground-secondary"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {setupElapsed(snapshot.startedAt, snapshot.endedAt, now, m)}
        </Text>
      </View>
      {running ? (
        <View className="pt-1">
          {snapshot.stages.map((stage) => (
            <StageRow
              key={stage.id}
              stage={{ ...stage, detail: stage.detail ?? sandboxStageDetail(stage.id, sandbox, m) }}
              name={sandboxStageLabel(stage.id, snapshot, m)}
              scriptName={null}
              now={now}
              compact
            />
          ))}
          <View className="flex-row items-center justify-end gap-2 pt-1 pb-2">
            <Button label={gt`Cancel`} tone="text" size="compact" onPress={onCancel} />
            {onStartAgain && restoredAtMs === undefined ? (
              <Button
                label={gt`Run on ${{ machine }}`}
                size="compact"
                disabled={busy}
                onPress={() => startAgain("machine")}
              />
            ) : null}
          </View>
        </View>
      ) : snapshot.phase === "done" ? null : (
        <View className="gap-2 px-1 pt-2 pb-2">
          {line ? <Text className="text-xs text-foreground-secondary">{line}</Text> : null}
          {command ? (
            <View className="flex-row items-center gap-2">
              <Text
                selectable
                className="min-w-0 flex-1 rounded-md border border-border bg-card-alt px-3 py-2 font-mono text-xs"
              >
                {command}
              </Text>
              <Button
                label={gt`Copy`}
                size="compact"
                accessibilityLabel={gt`Copy command`}
                onPress={() => copyTextWithHaptic(command)}
              />
            </View>
          ) : null}
          {noRoom && admin ? <SandboxesInUse environmentId={environmentId} /> : null}
          {noRoom && !admin && problem.quota ? (
            <Text className="text-xs text-foreground-secondary">
              {computeUsedUpLabel(problem.quota.sandboxes, m)}
            </Text>
          ) : null}
          {fix && !admin ? (
            <Text className="text-xs text-foreground-secondary">
              {computeAdministratorLabel(machine, m)}
            </Text>
          ) : null}
          {onStartAgain && canRetry ? (
            <Button
              label={gt`Try again`}
              tone="primary"
              fullWidth
              disabled={busy}
              onPress={() => startAgain()}
            />
          ) : null}
          {restoredAtMs !== undefined ? (
            <Text className="text-xs text-foreground-secondary">
              {gt`Return to ${{ machine }} on the web or desktop.`}
            </Text>
          ) : onStartAgain ? (
            <Button
              label={gt`Run on ${{ machine }}`}
              fullWidth
              disabled={busy}
              onPress={() => startAgain("machine")}
            />
          ) : null}
        </View>
      )}
    </View>
  );
}

/** For administrators only: it names other people's threads. */
function SandboxesInUse({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data: inventory } = useEnvironmentQuery(computeEnvironment.inventory(environmentId));
  if (!inventory) return null;
  const takers = computeRoomTakers(inventory);
  const more = takers.length - SHOWN_SANDBOXES;
  return (
    <View className="gap-2">
      {takers.slice(0, SHOWN_SANDBOXES).map((item) => (
        <SandboxInUse
          key={item.target.targetId}
          item={item}
          environmentId={environmentId}
          nowMs={inventory.observedAtMs}
        />
      ))}
      {more > 0 ? (
        <Text className="text-xs text-foreground-secondary">{gt`${{ more }} more`}</Text>
      ) : null}
    </View>
  );
}

function SandboxInUse({
  item,
  environmentId,
  nowMs,
}: {
  readonly item: ComputeInventoryItem;
  readonly environmentId: EnvironmentId;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { target, threadIds } = item;
  const [threadId] = threadIds;
  const thread = useThreadShell(threadId ? { environmentId, threadId } : null);
  const title = thread?.title ?? computeShortName(target.name);
  const others = threadIds.length - 1;
  const size = computeSizeLabel(item, m);
  const activity = computeActivityLabel(item, nowMs, m);
  return (
    <View>
      <Text className="text-xs text-foreground" numberOfLines={1}>
        {others > 0 ? gt`${{ title }} and ${{ others }} more` : title}
      </Text>
      <Text className="text-xs text-foreground-secondary" numberOfLines={1}>
        {size === null ? activity : `${size} · ${activity}`}
      </Text>
    </View>
  );
}
