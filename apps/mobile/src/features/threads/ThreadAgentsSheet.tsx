import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadTurnSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import { setSidebarDetailsItem } from "@t3tools/client-runtime/state/thread-shelves";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { saveMobilePreferences } from "../../state/preferences";
import { environmentThreadDetails } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AgentSheetRow } from "./AgentSheetRow";
import { LineageAgentsView } from "./LineageAgentsView";
import { SubagentRow } from "./SubagentRow";
import { subagentThreadTarget } from "./threadAgentsPresentation";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useOpenAgentThread, type OpenAgentThread } from "./useOpenAgentThread";

export type AgentsSheetView = "turn" | "active" | "lineage";

export type ThreadAgentsRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly view?: AgentsSheetView;
};

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

interface AgentsViewProps {
  readonly thread: ScopedThreadRef;
  readonly openAgent: OpenAgentThread;
}

const EMPTY_TURN_SUBAGENTS_ATOM = Atom.make<ThreadTurnSubagents | null>(null).pipe(
  Atom.withLabel("mobile-thread-turn-subagents:empty"),
);

export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  return useAtomValue(
    target === null
      ? EMPTY_TURN_SUBAGENTS_ATOM
      : environmentThreadDetails.turnSubagentsAtom(target),
  );
}

function ActiveLineageView(props: AgentsViewProps) {
  return <LineageAgentsView thread={props.thread} scope="active" openAgent={props.openAgent} />;
}

function FullLineageView(props: AgentsViewProps) {
  return <LineageAgentsView thread={props.thread} scope="lineage" openAgent={props.openAgent} />;
}

const AGENTS_SHEET_VIEWS: Readonly<
  Record<
    AgentsSheetView,
    {
      readonly label: string;
      readonly Content: (props: AgentsViewProps) => ReactNode;
      readonly stores: boolean;
    }
  >
> = {
  turn: {
    label: msg("Turn", { $context: "agents sheet view, current turn" }),
    Content: TurnAgentsView,
    stores: false,
  },
  active: {
    label: msg("Active", { $context: "agents sheet view, live agents" }),
    Content: ActiveLineageView,
    stores: true,
  },
  lineage: {
    label: msg("Lineage", { $context: "agents sheet view, full agent tree" }),
    Content: FullLineageView,
    stores: true,
  },
};

const AGENTS_SHEET_VIEW_ORDER: ReadonlyArray<AgentsSheetView> = ["turn", "active", "lineage"];

export function ThreadAgentsSheet({ route }: StaticScreenProps<ThreadAgentsRouteParams>) {
  const target = useMemo(
    () => scopeThreadRef(route.params.environmentId, route.params.threadId),
    [route.params.environmentId, route.params.threadId],
  );
  const [view, setView] = useState<AgentsSheetView>(route.params.view ?? "turn");
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const openAgent = useOpenAgentThread(target);

  const selectView = (next: AgentsSheetView) => {
    setView(next);
    if (AGENTS_SHEET_VIEWS[next].stores) {
      void savePreferences({
        transform: (current) => ({
          threadCardDetails: setSidebarDetailsItem(
            { sidebarDetailsItems: current.threadCardDetails ?? {} },
            "agentLineage",
            next === "lineage",
          ),
        }),
      });
    }
  };

  const viewOptions = useMemo(
    () =>
      AGENTS_SHEET_VIEW_ORDER.map((value) => ({
        value,
        label: messages(AGENTS_SHEET_VIEWS[value].label),
      })),
    [messages],
  );
  const ActiveView = AGENTS_SHEET_VIEWS[view].Content;

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <View className="pb-2 pt-1">
        <SegmentedControl
          options={viewOptions}
          selected={view}
          onSelect={selectView}
          size="compact"
          role="tab"
        />
      </View>
      <ActiveView thread={target} openAgent={openAgent} />
    </ScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt("Agents")} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function TurnAgentsView({ thread, openAgent }: AgentsViewProps) {
  const messages = useMessages();
  const turn = useThreadTurnSubagents(thread);
  const subagents = turn?.subagents ?? [];
  const hasLiveAgent = (turn?.liveCount ?? 0) > 0;
  const workflowGroups = useMemo(
    () =>
      new Map(
        deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), messages).map((group) => [
          group.workflow.id,
          group,
        ]),
      ),
    [messages, subagents],
  );

  if (subagents.length === 0) {
    return (
      <Text className="pt-6 text-center text-sm text-foreground-muted">
        <T>No agents in this turn.</T>
      </Text>
    );
  }

  return (
    <>
      {subagents.map((subagent) => {
        const group = workflowGroups.get(subagent.id);
        return group === undefined ? (
          <View key={subagent.id} className="border-b border-border">
            <TurnAgentRow
              subagent={subagent}
              environmentId={thread.environmentId}
              tickSeconds={hasLiveAgent}
              onOpen={openAgent}
            />
          </View>
        ) : (
          <ThreadWorkflowGroup
            key={subagent.id}
            environmentId={thread.environmentId}
            subagent={subagent}
            group={group}
            onOpen={(threadId) => openAgent({ environmentId: thread.environmentId, threadId })}
          />
        );
      })}
    </>
  );
}

function TurnAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
  readonly onOpen: OpenAgentThread;
}) {
  const { subagent } = props;
  const gt = useGT();
  const reach = useLinkedThreadReach(props.environmentId, [subagent]);
  const target = subagentThreadTarget(
    subagent,
    props.environmentId,
    reach.ownConnection,
    reach.isLinked,
  );

  return (
    <AgentSheetRow
      target={target}
      title={subagent.title}
      onOpen={props.onOpen}
      readOnlyHint={gt("Provider-managed agent. Its work appears in the transcript.")}
      body={
        <SubagentRow
          environmentId={props.environmentId}
          subagent={subagent}
          canOpenRemote={target !== null}
          elapsed={<AgentElapsed subagent={subagent} tickSeconds={props.tickSeconds} />}
        />
      }
      stop={{ environmentId: props.environmentId, subagent }}
    />
  );
}

function AgentElapsed(props: {
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.subagent, props.tickSeconds);
  return elapsed === null ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function useSubagentElapsed(
  subagent: Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(subagent.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: subagent.status,
      startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
