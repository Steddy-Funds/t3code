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
import {
  type ComputeSandboxItem,
  computeShortName,
  computeThreadsLabel,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeSandboxStart, ComputeStartPlace, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { allSandboxesAtom, computeAdminAtom, useThreadAgentName } from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { ReturnButton, SandboxSheet, useThreadMachineName } from "./SandboxSheet";
import {
  SetupElapsed,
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
  const [busy, setBusy] = useState(false);
  const [returning, setReturning] = useState(false);
  const machine = useThreadMachineName(environmentId);
  const shell = useThreadShell({ environmentId, threadId: snapshot.threadId });
  const agent = useThreadAgentName({ environmentId, threadId: snapshot.threadId });
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const { title, line, command, fix, canRetry } = sandboxStartCopy(
    { ...snapshot, sandbox },
    {
      machine,
      agent,
      runtimeMode: shell?.runtimeMode ?? "full-access",
    },
    m,
  );
  const { problem, continues = false } = sandbox;
  const noRoom = problem?.reason === "no_room" && fix !== null;
  const failed = snapshot.phase === "failed";
  const startAgain = (place?: ComputeStartPlace) => {
    setBusy(true);
    void onStartAgain?.(place).finally(() => setBusy(false));
  };
  return (
    <View accessibilityLabel={gt`Sandbox setup`} className="py-1">
      <View className="min-h-11 flex-row items-center gap-2 border-b border-border px-1">
        <SetupHeaderLabel
          label={snapshot.phase === "done" ? sandboxReadyLabel(sandbox, savedAtLabel, m) : title}
          active={running}
          failed={failed}
        />
        <SetupElapsed startedAt={snapshot.startedAt} endedAt={snapshot.endedAt} live={running} />
      </View>
      {running ? (
        <View className="pt-1">
          {snapshot.stages.map((stage) => (
            <StageRow
              key={stage.id}
              stage={{ ...stage, detail: stage.detail ?? sandboxStageDetail(stage.id, sandbox, m) }}
              name={sandboxStageLabel(stage.id, snapshot, m)}
              scriptName={null}
              setupEndedAt={snapshot.endedAt}
              compact
            />
          ))}
          <View className="flex-row items-center justify-end gap-2 pt-1 pb-2">
            <Button label={gt`Cancel`} tone="text" size="compact" onPress={onCancel} />
            {onStartAgain && !continues ? (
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
          {noRoom ? (
            <SandboxesInUse environmentId={environmentId} count={problem.quota?.sandboxes} />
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
          {continues ? (
            <ReturnButton
              environmentId={environmentId}
              fullWidth
              onPress={() => setReturning(true)}
            />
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
      {returning ? (
        <SandboxSheet
          threadRef={{ environmentId, threadId: snapshot.threadId }}
          initial="return"
          onClose={() => setReturning(false)}
        />
      ) : null}
    </View>
  );
}

/** `count`: how many there are, for a server that doesn't list them to everyone. */
function SandboxesInUse({
  environmentId,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly count: number | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { data: seen } = useEnvironmentQuery(allSandboxesAtom(environmentId));
  if (!seen)
    return count === undefined ? null : (
      <Text className="text-xs text-foreground-secondary">{computeUsedUpLabel(count, m)}</Text>
    );
  const takers = computeRoomTakers(seen);
  const more = takers.length - SHOWN_SANDBOXES;
  return (
    <View className="gap-2">
      {takers.slice(0, SHOWN_SANDBOXES).map((item) => (
        <SandboxInUse
          key={item.target.targetId}
          item={item}
          environmentId={environmentId}
          nowMs={seen.observedAtMs}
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
  readonly item: ComputeSandboxItem;
  readonly environmentId: EnvironmentId;
  readonly nowMs: number;
}) {
  const m = useMessages();
  const { target, threadIds } = item;
  const [threadId] = threadIds;
  const thread = useThreadShell(threadId ? { environmentId, threadId } : null);
  const title = thread?.title ?? computeShortName(target.name);
  const size = computeSizeLabel(item, m);
  const activity = computeActivityLabel(item, nowMs, m);
  return (
    <View>
      <Text className="text-xs text-foreground" numberOfLines={1}>
        {computeThreadsLabel(title, threadIds.length, m)}
      </Text>
      <Text className="text-xs text-foreground-secondary" numberOfLines={1}>
        {size === null ? activity : `${size} · ${activity}`}
      </Text>
    </View>
  );
}
