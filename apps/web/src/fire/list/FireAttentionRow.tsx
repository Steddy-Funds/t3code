import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { ChevronRightIcon, SendIcon, TriangleAlertIcon } from "lucide-react";

import { useServerConfigs } from "~/state/entities";
import { fireAttentionItems } from "./attention";
import { openFiredMessagesList } from "./index";
import { useFireEntries } from "./outboxAdapter";
import { liveFiresAtom } from "./useFireShelf";

export function FireAttentionRow() {
  const entries = useFireEntries();
  const threads = useAtomValue(liveFiresAtom);
  const configs = useServerConfigs();
  const { waiting, stuck } = fireAttentionItems(entries, threads);
  if (!waiting.length && !stuck.length) {
    return Array.from(configs.values()).some((config) => config.environment.capabilities.fire) ? (
      <div className="h-6 shrink-0" aria-hidden />
    ) : null;
  }
  return <FireAttentionButton waiting={waiting.length} stuck={stuck.length} />;
}

function FireAttentionButton({ waiting, stuck }: { waiting: number; stuck: number }) {
  const gt = useGT();
  return (
    <button
      type="button"
      data-sidebar-row="fire:attention"
      className="flex h-6 w-full shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={openFiredMessagesList}
    >
      {stuck ? (
        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-destructive-foreground" />
      ) : (
        <SendIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 truncate tabular-nums">
        {waiting && stuck
          ? gt`${{ waiting }} waiting, ${{ stuck }} stuck`
          : waiting
            ? gt`${{ waiting }} waiting`
            : gt`${{ stuck }} stuck`}
      </span>
      <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
    </button>
  );
}
