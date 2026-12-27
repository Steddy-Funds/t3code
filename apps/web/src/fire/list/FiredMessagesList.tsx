import { useAtomValue } from "@effect/atom-react";
import {
  fireDestinations,
  fireRoutingStatus,
  type FireDestination,
} from "@t3tools/client-runtime/fire/presentation";
import type { FireShelfThread } from "@t3tools/client-runtime/state/fire-shelf";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { useGT, useMessages } from "gt-react";
import { SendIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { RelativeTimeLabel } from "~/components/sidebar/SidebarThreadRow";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentIdentities } from "~/state/environments";
import { DraftsSection, useDraftHistoryItems } from "../drafts";
import { MoveFire } from "../results/MoveFire";
import { useFireTarget } from "../results/useFireTarget";
import { fireAttentionItems, type AttentionItem } from "./attention";
import { FireMore } from "./FireShelf";
import { OPEN_FIRED_MESSAGES } from "./index";
import { LocalFireRow } from "./LocalFireRow";
import { fireEntries, useFireEntries } from "./outboxAdapter";
import { liveFiresAtom, useFireShelf } from "./useFireShelf";

function DeliveryRow({
  thread,
  destination,
  close,
}: {
  thread: FireShelfThread;
  destination: FireDestination | null;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const origin = { environmentId: thread.environmentId, threadId: thread.source.id };
  const target = useFireTarget(thread.environmentId, destination?.open ?? origin);
  return (
    <li className="flex min-w-0 items-center gap-1 py-1">
      <button
        type="button"
        className="-ms-2 min-w-0 flex-1 cursor-pointer space-y-1 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => {
          close();
          void target.open();
        }}
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 text-sm wrap-anywhere">
            {thread.source.title || gt`Fire and forget`}
          </span>
          <time
            dateTime={thread.fired.firedAt}
            className="shrink-0 text-xs text-muted-foreground tabular-nums"
          >
            <RelativeTimeLabel timestamp={thread.fired.firedAt} />
          </time>
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {destination?.label ?? fireRoutingStatus(thread.source, m)}
        </span>
      </button>
      <div className="flex w-14 shrink-0 justify-end">
        {destination?.movable ? <MoveFire origin={origin} delivery={destination.movable} /> : null}
      </div>
    </li>
  );
}

function FireSection({
  title,
  items,
  close,
  onDeleted,
}: {
  title: string;
  onDeleted: (id: string) => void;
  items: readonly AttentionItem[];
  close: () => void;
}) {
  const m = useMessages();
  const environments = useEnvironmentIdentities();
  if (!items.length) return null;
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <ul className="divide-y divide-border/60">
        {items.map((item) => {
          if (item.type === "local") {
            return (
              <LocalFireRow
                key={item.key}
                entry={item.entry}
                onDeleted={onDeleted}
                machine={
                  environments.find((env) => env.environmentId === item.entry.environmentId)?.label
                }
                close={close}
              />
            );
          }
          const destinations = fireDestinations(item.fired.deliveries, m);
          return destinations.length ? (
            destinations.map((destination) => (
              <DeliveryRow
                key={destination.id}
                thread={item}
                destination={destination}
                close={close}
              />
            ))
          ) : (
            <DeliveryRow key={item.key} thread={item} destination={null} close={close} />
          );
        })}
      </ul>
    </section>
  );
}

function DeletedFire({ id, onUndo }: { id: string; onUndo: () => void }) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const undo = async () => {
    if (!fireEntries || pending) return;
    setPending(true);
    try {
      const restored = await fireEntries.restore(id);
      if (!restored) setFailed(true);
      else onUndo();
    } catch {
      setFailed(true);
    }
    setPending(false);
  };
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-sm"
    >
      {failed ? gt`Could not restore the message.` : gt`Deleted`}
      <Button
        variant="outline"
        size="xs"
        disabled={pending}
        onClick={() => void undo()}
      >{gt`Undo`}</Button>
    </div>
  );
}

function FiredMessagesList({ close, drafts }: { close: () => void; drafts?: ReactNode }) {
  const gt = useGT();
  const configs = useServerConfigs();
  const live = useAtomValue(liveFiresAtom);
  const entries = useFireEntries();
  const draftHistory = useDraftHistoryItems();
  const [deleted, setDeleted] = useState<readonly string[]>([]);
  const onDeleted = (id: string) => setDeleted((previous) => [...previous, id]);
  const scopes = resolveOlderSettledScopes({
    environmentIds: [
      ...new Set([...configs.keys(), ...live.map((thread) => thread.environmentId)]),
    ],
  });
  const shelf = useFireShelf(scopes, true);
  const rows = shelf.items.filter((item) => item.type === "list-fired-thread");
  const more = shelf.items.find((item) => item.type === "list-fire-more");
  const { waiting, stuck } = fireAttentionItems(entries, [...live, ...rows]);
  const attention = new Set([...waiting, ...stuck].map((item) => item.key));
  const recent = rows.filter((item) => !attention.has(item.key));
  const hasDrafts =
    drafts !== undefined
      ? Boolean(drafts)
      : draftHistory.active.length > 0 || draftHistory.deleted.length > 0;

  return (
    <>
      {drafts !== undefined ? (
        drafts
      ) : (
        <DraftsSection active={draftHistory.active} deleted={draftHistory.deleted} close={close} />
      )}
      {deleted.map((id) => (
        <DeletedFire
          key={id}
          id={id}
          onUndo={() => setDeleted((previous) => previous.filter((item) => item !== id))}
        />
      ))}
      <FireSection title={gt`Waiting`} items={waiting} close={close} onDeleted={onDeleted} />
      <FireSection title={gt`Stuck`} items={stuck} close={close} onDeleted={onDeleted} />
      <FireSection title={gt`Fired`} items={recent} close={close} onDeleted={onDeleted} />
      {more ? <FireMore item={more} showMore={shelf.showMore} /> : null}
      {!deleted.length && !hasDrafts && !more && !attention.size && !recent.length ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{gt`No fired messages yet`}</p>
      ) : null}
    </>
  );
}

export function FiredMessagesDialog({ drafts }: { drafts?: ReactNode }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the box clock, command palette and Mail ask this window to show the list
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_FIRED_MESSAGES, show);
    return () => window.removeEventListener(OPEN_FIRED_MESSAGES, show);
  }, []);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup ref={popupRef} initialFocus={popupRef}>
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <SendIcon aria-hidden className="size-4" />
              {gt`Fired messages`}
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {open ? <FiredMessagesList drafts={drafts} close={() => setOpen(false)} /> : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
