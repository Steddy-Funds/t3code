import { useAtomValue } from "@effect/atom-react";
import {
  machineRequestAdministratorLabel,
  machineRequestAllowLabel,
  machineRequestCopy,
  machineRequestDisplay,
  machineRequestFailureMessage,
  type MachineRequestItem,
} from "@t3tools/client-runtime/machine-request";
import { savedAtLabel } from "@t3tools/client-runtime/state/compute";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { computeEnvironment, useThreadAgentName } from "../../state/compute";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";

const TITLE = msg("Machine access");
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/** An agent's ask to use a machine: an administrator allows it for a while, or anyone declines. */
export function MachineRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "machine_request") return null;
  const display = machineRequestDisplay(item, visibility, savedAtLabel, m);
  if (display.kind === "pending") {
    return <PendingMachineRequest environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere" ? LOCK_SYMBOL : display.allowed ? "checkmark" : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {m(TITLE)} · {display.label}
      </Text>
    </View>
  );
}

function PendingMachineRequest({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: MachineRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { request, threadId } = item;
  const server =
    useAtomValue(environmentIdentitiesAtom).find(
      (candidate) => candidate.environmentId === environmentId,
    )?.label ?? gt`This machine`;
  const agent = useThreadAgentName({ environmentId, threadId });
  const mayAnswer = useAtomValue(computeEnvironment.answerMachine.permissionAtom(environmentId));
  const mayAllow = useAtomValue(computeEnvironment.grant.permissionAtom(environmentId));
  const send = useAtomCommand(computeEnvironment.answerMachine, { reportFailure: false });
  const [busy, setBusy] = useState<"allow" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { title, reason, reach, runs } = machineRequestCopy(request, agent, m);
  const answer = async (choice: "allow" | "decline") => {
    setBusy(choice);
    setError(null);
    const result = await send({
      environmentId,
      input: { threadId, turnItemId: item.id, answer: choice },
    });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(machineRequestFailureMessage(squashAtomCommandFailure(result), request, m));
  };
  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">{title}</Text>
        <Text className="font-sans text-sm text-foreground">{reason}</Text>
      </View>
      <View className="gap-1">
        <Text className="font-sans text-xs text-foreground-muted">{reach}</Text>
        {request.folders.map((folder) => (
          <Text key={folder} className="font-mono text-xs text-foreground-muted">
            {folder}
          </Text>
        ))}
        {runs ? <Text className="font-sans text-xs text-foreground-muted">{runs.note}</Text> : null}
        {runs?.command === undefined ? null : (
          <Text className="font-mono text-xs text-foreground" selectable>
            {runs.command}
          </Text>
        )}
        {runs?.after === undefined ? null : (
          <Text className="font-sans text-xs text-foreground-muted">{runs.after}</Text>
        )}
      </View>
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : !mayAllow ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {machineRequestAdministratorLabel(server, m)}
        </Text>
      ) : null}
      <Button
        label={machineRequestAllowLabel(request, m)}
        tone="primary"
        fullWidth
        loading={busy === "allow"}
        disabled={busy !== null || !mayAnswer || !mayAllow}
        onPress={() => void answer("allow")}
      />
      <Button
        label={gt`Not now`}
        tone="text"
        loading={busy === "decline"}
        disabled={busy !== null || !mayAnswer}
        onPress={() => void answer("decline")}
      />
    </View>
  );
}
