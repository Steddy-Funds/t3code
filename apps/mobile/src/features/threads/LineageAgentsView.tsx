import { useAtomValue } from "@effect/atom-react";
import { flattenAgentTree } from "@t3tools/client-runtime/state/thread-relationships";
import { shortProjectDisplayNames } from "@t3tools/client-runtime/state/thread-shelves";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT } from "gt-react-native";
import { useMemo } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useProjects } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import { tokenBurnRates } from "../../state/tokenBurnRates";
import { AgentSheetRow } from "./AgentSheetRow";
import type { OpenAgentThread } from "./useOpenAgentThread";

export function LineageAgentsView(props: {
  readonly thread: ScopedThreadRef;
  readonly scope: "active" | "lineage";
  readonly openAgent: OpenAgentThread;
}) {
  const gt = useGT();
  const tree = useAtomValue(environmentThreadShells.agentTreeAtom(props.thread));
  const burnRates = useAtomValue(tokenBurnRates.treeRatesAtom);
  const projects = useProjects();

  const shortProjectNamesByKey = useMemo(() => {
    const shortNames = shortProjectDisplayNames(projects.map((project) => project.title));
    return new Map(
      projects.map((project) => [
        `${project.environmentId}:${project.id}`,
        shortNames.get(project.title) ?? project.title,
      ]),
    );
  }, [projects]);

  if (tree === null) {
    return (
      <Text className="pt-6 text-center text-sm text-foreground-muted">
        <T>No agents in this lineage.</T>
      </Text>
    );
  }

  const rows = flattenAgentTree(tree, props.scope, burnRates);
  const rootProjectKey =
    tree.node === null ? null : `${tree.node.environmentId}:${tree.node.thread.projectId}`;
  const hasMultipleProjects = rows.some(
    (row) =>
      row.node !== null &&
      `${row.node.environmentId}:${row.node.thread.projectId}` !== rootProjectKey,
  );

  return (
    <View>
      {rows.map((row) => {
        const { node } = row;
        const rate = node === null ? 0 : (burnRates.get(node.key) ?? 0);
        const formattedRate = rate > 0 ? formatTokens(rate) : null;
        const projectName =
          hasMultipleProjects && node !== null
            ? (shortProjectNamesByKey.get(`${node.environmentId}:${node.thread.projectId}`) ?? null)
            : null;
        const title = node?.thread.title ?? gt("Starting agent");
        const statusLabel = row.working
          ? gt("Working", { $context: "agent status" })
          : gt("Idle", { $context: "agent status" });

        return (
          <View key={row.key} className="border-b border-border">
            <AgentSheetRow
              target={
                node === null
                  ? null
                  : { environmentId: node.environmentId, threadId: node.thread.id }
              }
              title={node?.thread.title ?? null}
              onOpen={props.openAgent}
              depth={row.depth}
              readOnlyHint={gt("Starting agent. Its thread is not ready yet.")}
              body={
                <View
                  className="min-w-0 flex-row items-center gap-2"
                  accessibilityLabel={
                    projectName
                      ? gt("{title}, {project}, {status}", {
                          title,
                          project: projectName,
                          status: statusLabel,
                        })
                      : gt("{title}, {status}", { title, status: statusLabel })
                  }
                >
                  <View
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      row.working ? "bg-info-foreground" : "bg-foreground-muted/40",
                    )}
                  />
                  <View className="min-w-0 flex-1">
                    <Text
                      className={cn(
                        "text-sm",
                        row.working ? "font-t3-medium text-foreground" : "text-foreground-muted",
                      )}
                      numberOfLines={1}
                    >
                      {title}
                    </Text>
                    {projectName ? (
                      <Text className="text-xs text-foreground-tertiary" numberOfLines={1}>
                        {projectName}
                      </Text>
                    ) : null}
                  </View>
                </View>
              }
              trailing={
                formattedRate ? (
                  <View
                    accessible
                    accessibilityLabel={gt("{rate} tokens per minute", { rate: formattedRate })}
                    className="shrink-0 flex-row items-center gap-0.5"
                  >
                    <SymbolView
                      name="flame"
                      size={12}
                      tintColorClassName="accent-warning-foreground"
                      type="monochrome"
                    />
                    <Text className="text-xs tabular-nums text-foreground-muted">
                      {`${formattedRate}/m`}
                    </Text>
                  </View>
                ) : null
              }
            />
          </View>
        );
      })}
      {rows.length === 1 ? (
        <Text className="pt-4 text-center text-xs text-foreground-muted">
          {props.scope === "active"
            ? gt("No active agents below this thread.")
            : gt("No child agents in this lineage.")}
        </Text>
      ) : null}
    </View>
  );
}
