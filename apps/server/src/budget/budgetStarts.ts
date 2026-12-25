import type { OrchestrationV2AppThread } from "@t3tools/contracts";

export const isLaunchedByAgent = ({
  createdBy,
  creationSource,
  lineage,
}: Pick<OrchestrationV2AppThread, "createdBy" | "creationSource" | "lineage">) =>
  lineage.parentThreadId === null && createdBy === "agent" && creationSource === "mcp";

export const startRefusedText = ({ title }: Pick<OrchestrationV2AppThread, "title">) =>
  `A budget stopped "${title}", so no agent, thread or fork starts under it. It can once that budget is raised or the stopped work may go on.`;
