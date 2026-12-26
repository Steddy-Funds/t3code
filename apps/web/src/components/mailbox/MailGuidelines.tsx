import type { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";
import { ChevronDownIcon, DollarSignIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { mailboxEnvironment } from "~/state/mailbox";
import { useEnvironmentQuery } from "~/state/query";

import ChatMarkdown from "../ChatMarkdown";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:[-*>]|\d+\.)\s+/, "")
        .replaceAll(/[*_`]/g, "")
        .trim(),
    )
    .find((line) => line !== "" && !line.startsWith("#")) ?? "";

export function MailGuidelines({ environmentId }: { environmentId: EnvironmentId }) {
  const [open, setOpen] = useState(false);
  const { data } = useEnvironmentQuery(mailboxEnvironment.guidelines({ environmentId, input: {} }));
  if (!data?.text) return null;
  return (
    <div className="mt-4 overflow-hidden rounded-xl border border-border bg-card">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <DollarSignIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium">
            <T>Spend guidelines</T>
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {open ? null : firstLine(data.text)}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="border-t border-border px-3 py-2.5">
            <ChatMarkdown text={data.text} cwd={undefined} environmentId={environmentId} />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
