import { useAtom } from "@effect/atom-react";
import { formatPercent } from "@t3tools/client-runtime/state/machineFormat";
import {
  nodePowerAction,
  nodePowerCopy,
  nodePowerPreview,
  workerCondition,
  workerFailed,
  workerKey,
  workerRepliesAtom,
  type WorkerReply,
} from "@t3tools/client-runtime/state/machineResources";
import type {
  EnvironmentId,
  NodePowerInput,
  NodePowerResult,
  NodePowerStatus,
  WorkerNode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent } from "react";
import { View } from "react-native";

import { machineResources } from "../../state/machineResources";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/cn";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { MachineCard } from "./MachineCard";
import { SegmentBar } from "./SegmentBar";

const STATE_CLASS_NAMES = {
  awake: "text-adaptive-emerald-600-400",
  waking: "text-adaptive-sky-600-400",
  draining: "text-warning-foreground",
  asleep: "text-foreground-muted",
} as const satisfies Record<WorkerNode["state"], string>;

const NO_REPLY = { pending: false, result: null } as const;

/** One hub's workers, under how much of its monthly budget is spent. */
export function WorkerPower({
  environmentId,
  status,
  showBudget,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: NodePowerStatus;
  /** Where the sheet's own subtitle can't: with several hubs, each needs its own. */
  readonly showBudget: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  if ("error" in status)
    return (
      <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
        {status.error}
      </Text>
    );
  if (!("nodes" in status)) return null;
  const copy = nodePowerCopy(status, m);
  const spent = status.capUsd > 0 ? (status.spentUsd / status.capUsd) * 100 : 0;
  return (
    <View className="gap-2">
      {showBudget ? (
        <Text className="px-1 text-xs tabular-nums text-foreground-muted">{copy.budget}</Text>
      ) : null}
      <View className="flex-row items-center gap-3 px-1">
        <View className="min-w-0 flex-1">
          <SegmentBar percent={spent} tripped={status.capped} />
        </View>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {gt({
            context: "monthly budget of the AWS workers",
          })`${{ percent: formatPercent(spent) }} of cap`}
        </Text>
      </View>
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
  const gt = useGT();
  const key = workerKey(environmentId, node.slot);
  const [replies, setReplies] = useAtom(workerRepliesAtom);
  const { pending, result: reply } = replies[key] ?? NO_REPLY;
  const answer = (next: Omit<WorkerReply, "about">) =>
    setReplies((all) => ({ ...all, [key]: { ...next, about: workerCondition(node, capped) } }));
  const action = nodePowerAction(node, capped);
  const confirm = action === "preview" ? nodePowerPreview(reply) : null;
  const invoke = async (
    intent: NodePowerInput["action"],
    meanwhile: NodePowerResult | null = null,
  ) => {
    answer({ pending: true, result: meanwhile });
    const result = await send({ environmentId, input: { slot: node.slot, action: intent } });
    answer({
      pending: false,
      result: result._tag === "Success" ? result.value : { error: copy.failure },
    });
  };
  const askAgain = useEffectEvent(() => {
    if (confirm !== null && !pending) void invoke("preview", reply);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a confirm kept while the workers were closed or their hub was away must list the threads of now, and neither return has a handler here
  useEffect(() => askAgain(), []);
  const blocked = node.state === "asleep" && (capped || node.held);
  const failed = workerFailed(node);
  // The disabled button is one word, so a hold without a note of its own still says why.
  const note = node.note ? copy.note(node.note) : blocked && !capped ? copy.hold : null;
  return (
    <MachineCard tone={confirm || failed ? "confirm" : "plain"} className="gap-2">
      <View className="min-h-[44px] flex-row items-center gap-2">
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-foreground">{node.slot}</Text>
          <Text className={cn("text-xs", STATE_CLASS_NAMES[node.state])}>
            {copy.states[node.state]}
          </Text>
        </View>
        {blocked ? (
          <Button
            label={
              capped
                ? gt({ context: "a worker that cannot wake: monthly budget is spent" })`Capped`
                : gt({ context: "a worker that cannot wake: someone holds it" })`Held`
            }
            disabled
            onPress={() => {}}
          />
        ) : action && !confirm ? (
          <Button
            loading={pending}
            label={action === "wake" ? copy.wake : copy.sleep}
            onPress={() => void invoke(action)}
          />
        ) : null}
      </View>
      {note === null ? null : (
        <Text
          className={cn("text-sm", failed ? "text-danger-foreground" : "text-foreground-muted")}
        >
          {note}
        </Text>
      )}
      {reply && "error" in reply ? (
        <View className="flex-row items-center gap-2">
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-danger-foreground">
            {reply.error}
          </Text>
          <Button label={gt`Dismiss`} onPress={() => answer(NO_REPLY)} />
        </View>
      ) : null}
      {confirm ? (
        <View className="gap-2 border-t border-border pt-3">
          <Text className="font-t3-bold text-foreground">{copy.confirm(node.slot)}</Text>
          {confirm === "unavailable" ? (
            <Text className="text-sm">{copy.unavailable}</Text>
          ) : confirm.length === 0 ? (
            <Text className="text-sm text-foreground-muted">{copy.none}</Text>
          ) : (
            <>
              <Text className="text-sm">{copy.warning}</Text>
              <View className="rounded-xl border border-border bg-sheet px-3 py-2">
                <Text className="text-sm text-foreground-muted">
                  {confirm.map((thread) => `• ${thread}`).join("\n")}
                </Text>
              </View>
            </>
          )}
          <View className="flex-row flex-wrap justify-end gap-2">
            <Button label={copy.cancel} onPress={() => answer(NO_REPLY)} />
            <Button
              tone="danger"
              label={copy.sleep}
              disabled={pending}
              onPress={() => void invoke("sleep")}
            />
          </View>
        </View>
      ) : null}
    </MachineCard>
  );
}
