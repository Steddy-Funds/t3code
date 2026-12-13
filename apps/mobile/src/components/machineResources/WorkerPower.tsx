import { useAtomValue } from "@effect/atom-react";
import {
  nodePowerAction,
  nodePowerCopy,
  nodePowerPreview,
} from "@t3tools/client-runtime/state/machineResources";
import type {
  EnvironmentId,
  NodePowerInput,
  NodePowerResult,
  WorkerNode,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { machineResources } from "../../state/machineResources";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";

export function WorkerPower({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const result = useAtomValue(machineResources.machine(environmentId));
  const allowed = useAtomValue(machineResources.nodePower.permissionAtom(environmentId));
  const m = useMessages();
  const status = AsyncResult.isSuccess(result) ? result.value.nodePower : undefined;
  if (!status || !allowed) return null;
  if ("error" in status)
    return (
      <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
        {status.error}
      </Text>
    );
  if (!("nodes" in status)) return null;
  const copy = nodePowerCopy(status, m);
  return (
    <View className="gap-2">
      <Text className="font-t3-medium text-sm text-foreground">{copy.title}</Text>
      <Text className="text-xs text-foreground-muted">{copy.budget}</Text>
      {status.capped ? <Text className="text-sm text-danger-foreground">{copy.cap}</Text> : null}
      {status.nodes.map((node) => (
        <WorkerRow
          key={node.slot}
          node={node}
          capped={status.capped}
          copy={copy}
          environmentId={environmentId}
        />
      ))}
    </View>
  );
}

function WorkerRow({
  node,
  capped,
  copy,
  environmentId,
}: {
  readonly node: WorkerNode;
  readonly capped: boolean;
  readonly copy: ReturnType<typeof nodePowerCopy>;
  readonly environmentId: EnvironmentId;
}) {
  const send = useAtomCommand(machineResources.nodePower);
  const [pending, setPending] = useState(false);
  const [reply, setReply] = useState<NodePowerResult | null>(null);
  const action = nodePowerAction(node, capped);
  const confirm = action === "preview" ? nodePowerPreview(reply) : null;
  const invoke = async (intent: NodePowerInput["action"]) => {
    setPending(true);
    setReply(null);
    const result = await send({ environmentId, input: { slot: node.slot, action: intent } });
    setReply(result._tag === "Success" ? result.value : { error: copy.failure });
    setPending(false);
  };
  return (
    <View className="gap-2 border-t border-border pt-2">
      <View className="flex-row items-center gap-2">
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-t3-medium text-foreground">{node.slot}</Text>
          <Text className="text-xs text-foreground-muted">{copy.states[node.state]}</Text>
        </View>
        {node.state === "asleep" && (capped || node.held) ? (
          <Button
            size="compact"
            label={capped ? copy.cap : copy.hold}
            disabled
            onPress={() => {}}
          />
        ) : action && !confirm ? (
          <Button
            size="compact"
            loading={pending}
            label={action === "wake" ? copy.wake : copy.sleep}
            onPress={() => void invoke(action)}
          />
        ) : null}
      </View>
      {node.note ? (
        <Text className="text-sm text-foreground-muted">{copy.note(node.note)}</Text>
      ) : null}
      {reply && "error" in reply ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {reply.error}
        </Text>
      ) : null}
      {confirm ? (
        <View className="gap-2">
          <Text className="text-sm font-t3-medium">{copy.confirm(node.slot)}</Text>
          {confirm === "unavailable" ? (
            <Text className="text-sm">{copy.unavailable}</Text>
          ) : confirm.length === 0 ? (
            <Text className="text-sm text-foreground-muted">{copy.none}</Text>
          ) : (
            <>
              <Text className="text-sm">{copy.warning}</Text>
              <Text className="text-sm text-foreground-muted">{confirm.join("\n")}</Text>
            </>
          )}
          <View className="flex-row flex-wrap justify-end gap-2">
            <Button size="compact" label={copy.cancel} onPress={() => setReply(null)} />
            <Button
              size="compact"
              tone="danger"
              label={copy.sleep}
              onPress={() => void invoke("sleep")}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
