import { setSidebarDetailsItem } from "@t3tools/client-runtime/state/thread-shelves";
import {
  agentTreeKey,
  type AgentTree,
  isActiveAgentTree,
  remoteAgentName,
} from "@t3tools/client-runtime/state/thread-relationships";
import type { AgentLineageNode, AgentTreeSummary } from "@t3tools/client-runtime/state/threads";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { BotIcon, UnplugIcon } from "lucide-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { agentTreeFamilies } from "../../state/threads";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { part as gtPart, plural, useGT } from "gt-react";
import { useRef, type MouseEvent } from "react";

import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { cn } from "~/lib/utils";
import { useAgentTree } from "../../state/entities";
import { tokenBurnRates, useTreeBurnRate } from "../../state/tokenBurnRates";
import { ThreadPromotionButton } from "../ThreadPromotionButton";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BurnRateValue } from "./SidebarBurnRate";

const stopRowActivation = (event: MouseEvent<HTMLElement>) => event.stopPropagation();

function setFullLineage(on: boolean) {
  updateClientSettings({
    sidebarDetailsItems: setSidebarDetailsItem(getClientSettings(), "agentLineage", on),
  });
}

export function SidebarAgentBadge(props: {
  threadRef: ScopedThreadRef;
  agents: AgentTreeSummary;
  fullLineage: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { agents, open, onOpenChange: setOpen } = props;
  const pressedBy = useRef("mouse");
  const openThread = (threadRef: ScopedThreadRef) => {
    setOpen(false);
    props.onThreadActivate(threadRef);
  };
  // Lineage reads grey once every agent below the thread is idle.
  const active = !props.fullLineage || agents.descendantsLive > 0;
  const label = props.fullLineage
    ? gt`${{ count: agents.live }} of ${{ total: agents.size }} agents working`
    : gt`${plural({ count: agents.live }, { one: gtPart`${{ count: agents.live }} agent working`, other: gtPart`${{ count: agents.live }} agents working` })}`;
  const offlineLabel =
    agents.unreachable > 0
      ? gt`${plural({ count: agents.unreachable }, { one: gtPart`${{ count: agents.unreachable }} agent offline`, other: gtPart`${{ count: agents.unreachable }} agents offline` })}`
      : null;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        closeOnClick={false}
        render={
          <button
            type="button"
            aria-label={offlineLabel === null ? label : `${label}, ${offlineLabel}`}
            onPointerDown={(event) => {
              stopRowActivation(event);
              pressedBy.current = event.pointerType;
            }}
            // Touch has no hover, so there a tap opens and closes the card.
            onClick={(event) => {
              stopRowActivation(event);
              setOpen(pressedBy.current === "touch" && !open);
            }}
            className="inline-flex shrink-0 cursor-default items-center gap-0.5 rounded-sm font-normal text-xs tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <BotIcon
          aria-hidden
          className={cn("size-3 shrink-0", active ? "text-info-foreground" : "text-icon-muted")}
        />
        <span className="text-secondary-label">
          {props.fullLineage ? `${agents.live}/${agents.size}` : agents.live}
        </span>
        {offlineLabel === null ? null : (
          <UnplugIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
        )}
      </TooltipTrigger>
      <TooltipPopup
        side="top"
        sideOffset={0}
        variant="glass"
        // React bubbles portal events through the row, which would open the thread.
        onClick={stopRowActivation}
        onPointerDown={stopRowActivation}
        className="pointer-events-auto text-left whitespace-normal"
      >
        {/* The popup's viewport hugs its content, so the width lives here. */}
        <div className="w-64 max-w-[calc(100vw-3rem)]">
          <div className="flex items-center justify-between gap-2 pb-1.5">
            <span className="font-medium text-foreground text-xs">{gt`Agents`}</span>
            <ToggleGroup
              value={[props.fullLineage ? "lineage" : "active"]}
              onValueChange={(value) => {
                const next = value[0];
                if (next !== undefined) setFullLineage(next === "lineage");
              }}
            >
              <ToggleGroupItem value="active">
                {gt({ context: "agent lineage scope" })`Active`}
              </ToggleGroupItem>
              <ToggleGroupItem value="lineage">
                {gt({ context: "agent lineage scope" })`Lineage`}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
          <div className="-mx-1 max-h-[calc(var(--available-height)-3rem)] overflow-y-auto overscroll-contain px-1">
            <AgentLineageTree
              threadRef={props.threadRef}
              fullLineage={props.fullLineage}
              onOpenThread={openThread}
            />
          </div>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

// Mounted only while the card is open, so closed rows never subscribe to the whole tree.
function AgentLineageTree(props: {
  threadRef: ScopedThreadRef;
  fullLineage: boolean;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  useAtomMount(agentTreeFamilies.mountAtom(props.threadRef, "lineage"));
  const familyRead = useAtomValue(agentTreeFamilies.readAtom(props.threadRef));
  const tree = useAgentTree(props.threadRef);
  const burnRates = useAtomValue(tokenBurnRates.treeRatesAtom);
  if (tree === null) return null;
  return (
    <>
      <ul className="flex flex-col gap-0.5">
        <AgentLineageRows
          tree={tree}
          treeKey={agentTreeKey(tree, "root", 0)}
          depth={0}
          fullLineage={props.fullLineage}
          burnRates={burnRates}
          onOpenThread={props.onOpenThread}
        />
      </ul>
      {props.fullLineage && familyRead === "failed" ? (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => agentTreeFamilies.retry(appAtomRegistry, props.threadRef)}
        >
          {gt`Could not load finished agents. Retry`}
        </Button>
      ) : null}
    </>
  );
}

function AgentLineageRows(props: {
  tree: AgentTree<AgentLineageNode>;
  treeKey: string;
  depth: number;
  fullLineage: boolean;
  burnRates: ReadonlyMap<string, number>;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { tree } = props;
  const { node } = tree;
  const failed = !tree.working && !tree.lastSeenWorking && node?.thread.status === "failed";
  // An agent that stopped stays listed while its five-minute rate winds down.
  const children = props.fullLineage
    ? tree.children
    : tree.children.filter((child) => isActiveAgentTree(child, props.burnRates));
  const content = (
    <>
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          tree.working
            ? "bg-info-foreground"
            : failed
              ? "bg-destructive"
              : "bg-muted-foreground/40",
        )}
      />
      <span
        className={cn(
          "min-w-0 truncate",
          tree.working ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {node?.thread.title ??
          (tree.remote === undefined ? gt`Starting agent` : remoteAgentName(tree.remote))}
      </span>
      {tree.lastSeenWorking ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
          <UnplugIcon aria-hidden className="size-3" />
          <span aria-hidden>{gt({ context: "agent status" })`Offline`}</span>
          <span className="sr-only">
            {gt({ context: "screen reader status suffix" })`, offline, last seen working`}
          </span>
        </span>
      ) : failed ? (
        <span className="shrink-0 text-destructive-foreground">
          {gt({ context: "agent status" })`Failed`}
        </span>
      ) : (
        <span className="sr-only">
          {tree.working
            ? gt({ context: "screen reader status suffix" })`, working`
            : gt({ context: "screen reader status suffix" })`, idle`}
        </span>
      )}
      {node === null ? null : (
        <LineageBurnRate threadRef={scopeThreadRef(node.environmentId, node.thread.id)} />
      )}
    </>
  );
  return (
    <>
      <li
        className="flex min-w-0 items-center gap-1"
        style={{ paddingInlineStart: `${props.depth * 0.875}rem` }}
      >
        {node === null ? (
          <span className="flex min-w-0 items-center gap-1.5 px-1 py-0.5 text-xs">{content}</span>
        ) : (
          <>
            <button
              type="button"
              onClick={() => props.onOpenThread(scopeThreadRef(node.environmentId, node.thread.id))}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {content}
            </button>
            <ThreadPromotionButton environmentId={node.environmentId} thread={node.thread} />
          </>
        )}
      </li>
      {children.map((child, index) => {
        const key = agentTreeKey(child, props.treeKey, index);
        return (
          <AgentLineageRows
            key={key}
            tree={child}
            treeKey={key}
            depth={props.depth + 1}
            fullLineage={props.fullLineage}
            burnRates={props.burnRates}
            onOpenThread={props.onOpenThread}
          />
        );
      })}
    </>
  );
}

/** The agent and everything below it, like the row's own number. */
function LineageBurnRate(props: { threadRef: ScopedThreadRef }) {
  const tokensPerMinute = useTreeBurnRate(props.threadRef);
  return tokensPerMinute > 0 ? (
    <BurnRateValue tokensPerMinute={tokensPerMinute} className="ml-auto pl-2" />
  ) : null;
}
