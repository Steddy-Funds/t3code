import { remoteAgentName } from "@t3tools/client-runtime/state/thread-relationships";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { BurnRate } from "../../components/BurnRate";
import { AppText as Text } from "../../components/ui/AppText";
import { TreeRow } from "../../components/ui/TreeRow";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useTreeBurnRate } from "../../state/tokenBurnRates";
import { AgentPromotionMenu } from "./AgentPromotionMenu";
import type { LineageAgentItem, LineageAgentStatus } from "./lineageAgents";
import {
  SubagentMetadataSegments,
  type HoistedSubagentMetadataContext,
  type SubagentProviderLookup,
} from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import type { SubagentRowTone } from "./threadAgentsPresentation";
import { formatThreadCost, formatThreadUsageSummary } from "./threadUsageSummary";
import type { OpenAgentThread } from "./useOpenAgentThread";
import { useSubagentStop } from "./useSubagentStop";

const STATUS_TONE = {
  starting: "working",
  approval: null,
  input: null,
  working: "working",
  waiting: "working",
  offline: "stopped",
  failed: "failed",
  stopped: "stopped",
  done: "completed",
} as const satisfies Record<LineageAgentStatus, SubagentRowTone | null>;

function useThreadUsage(thread: ScopedThreadRef | null, threadOnly = false) {
  return useEnvironmentQuery(
    thread === null
      ? null
      : serverEnvironment.threadUsage({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId, ...(threadOnly ? { threadOnly } : {}) },
        }),
  );
}

/** What the whole family has used so far and burns now. */
export function AgentsFamilySummary(props: { readonly thread: ScopedThreadRef }) {
  const m = useMessages();
  const rate = useTreeBurnRate(props.thread);
  const summary = formatThreadUsageSummary(useThreadUsage(props.thread).data, m);
  if (summary === null && rate <= 0) return null;
  return (
    <View className="min-h-9 flex-row items-center gap-3 rounded-xl border border-border bg-grouped-card px-3 py-2">
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted tabular-nums">
        {summary?.line}
      </Text>
      <BurnRate rate={rate} strong />
    </View>
  );
}

export function LineageAgentRow(props: {
  readonly item: LineageAgentItem;
  readonly openAgent: OpenAgentThread;
  readonly elapsed: ReactNode;
  readonly sheetEnvironmentId: ScopedThreadRef["environmentId"];
  readonly providerLookup: SubagentProviderLookup;
  readonly projectsById: HoistedSubagentMetadataContext["projectsById"];
  /** The sheet's own thread: a row names its project only where it differs from this one's. */
  readonly sheetThread: HoistedSubagentMetadataContext["parentShell"];
}) {
  const { item } = props;
  const gt = useGT();
  const node = item.node;
  const thread = node?.thread ?? null;
  const target =
    node === null ? null : { environmentId: node.environmentId, threadId: node.thread.id };
  const usage = useThreadUsage(target, true).data;
  const stop = useSubagentStop({
    environmentId: node?.environmentId ?? props.sheetEnvironmentId,
    subagent: null,
    childThreadId: thread?.id ?? null,
    childShell: thread,
    active: item.level > 0 && item.status === "working",
  });
  const count = item.liveBelow;
  const statusLabel = {
    starting: gt({ context: "agent status" })`Starting`,
    approval: gt({ context: "agent status" })`Waiting for approval`,
    input: gt({ context: "agent status" })`Waiting for input`,
    working: gt({ context: "agent status" })`Working`,
    waiting: gt`${plural({ count }, { one: part`Waiting on ${{ count }} agent`, other: part`Waiting on ${{ count }} agents` })}`,
    offline: gt({ context: "agent status" })`Offline, last seen working`,
    failed: gt({ context: "agent status" })`Failed`,
    stopped: gt({ context: "agent status" })`Stopped`,
    done: gt({ context: "agent status" })`Done`,
  }[item.status];
  const tone = STATUS_TONE[item.status];
  const cost = formatThreadCost(usage);

  const row = (
    <TreeRow
      level={item.level}
      branch={item.branch}
      stem={item.stem}
      trunkLines={item.trunkLines}
      leading={
        tone === null ? (
          <View className="h-2 w-2 rounded-full bg-warning-foreground" />
        ) : (
          <SubagentStatusDot tone={tone} placement="sheet" halo />
        )
      }
      title={
        thread?.title ??
        (item.remote === undefined ? gt`Starting agent` : remoteAgentName(item.remote))
      }
      meta={
        <>
          <Text
            textRole="label"
            className={cn(
              "shrink-0 font-t3-medium",
              tone === null ? "text-warning-foreground" : SUBAGENT_TONE_TEXT_CLASS[tone],
            )}
          >
            {statusLabel}
          </Text>
          {props.elapsed}
          {node !== null ? (
            <SubagentMetadataSegments
              environmentId={node.environmentId}
              subagent={{
                threadId: node.thread.lineage.parentThreadId ?? node.thread.id,
                childThreadId: node.thread.id,
                model: node.thread.modelSelection.model,
                modelSelection: node.thread.modelSelection,
                providerInstanceId: node.thread.providerInstanceId,
                title: node.thread.title,
                prompt: "",
                status: "completed",
                result: null,
              }}
              hoisted={
                node.environmentId === props.sheetEnvironmentId
                  ? {
                      providerLookup: props.providerLookup,
                      parentShell: props.sheetThread,
                      childShell: node.thread,
                      projectsById: props.projectsById,
                    }
                  : undefined
              }
            />
          ) : null}
        </>
      }
      trailing={
        <View className="shrink-0 items-end gap-0.5">
          <BurnRate rate={item.burnRate} />
          {cost === null ? null : (
            <Text className="text-xs tabular-nums text-foreground-muted">{cost}</Text>
          )}
        </View>
      }
      onPress={target === null ? undefined : () => props.openAgent(target, thread?.title ?? null)}
      accessibilityHint={
        target !== null
          ? gt`Opens this agent's thread`
          : item.remote === undefined
            ? gt`Starting agent. Its thread is not ready yet.`
            : gt`Runs on ${{ machine: item.remote.label }}, which this device cannot open.`
      }
      stop={stop}
    />
  );
  if (target === null || stop !== null) return row;
  return (
    <View className="flex-row items-center">
      <View className="min-w-0 flex-1">{row}</View>
      <AgentPromotionMenu target={target} thread={thread} />
    </View>
  );
}
