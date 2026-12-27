import { useAtomValue } from "@effect/atom-react";
import { fireDestinations } from "@t3tools/client-runtime/fire/presentation";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { SendIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useStableCallback } from "~/hooks/useStableCallback";
import { preserveFocusOnThreadEntry } from "~/lib/terminalFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { readThreadShell } from "~/state/entities";
import { isThreadPoppedOut } from "~/threadPopoutStore";
import { isThreadRoutePathname, resolveThreadRouteTarget } from "~/threadRoutes";
import { isLocallyFiredThread, useFireEntries } from "../list/outboxAdapter";
import { liveFiresAtom } from "../list/useFireShelf";
import { fireActivity, useFireActivity, type FireActivity } from "./activity";
import {
  pendingFireResults,
  rememberFireResult,
  seenFireResults,
  type FireResultNotice,
} from "./deliveries";
import { MoveFire } from "./MoveFire";
import { useFireTarget } from "./useFireTarget";

const VISIBLE_MS = 8_000;

export function FireResults() {
  const activity = useFireActivity();
  const threads = useAtomValue(liveFiresAtom);
  const outbox = useFireEntries();
  const [seen, setSeen] = useState(() => seenFireResults(Date.now()));
  const pending = pendingFireResults(
    threads,
    (id) =>
      !outbox.some((entry) => entry.input.threadId === id && entry.deletedAt) &&
      isLocallyFiredThread(id),
    seen,
  );
  return pending.map((result) => (
    <FireNotice
      key={result.key}
      result={result}
      activity={activity}
      onDone={() => setSeen((previous) => new Set(previous).add(result.key))}
    />
  ));
}

function FireNotice({
  result,
  activity,
  onDone,
}: {
  result: FireResultNotice;
  activity: FireActivity;
  onDone: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const sheetLayout = useRightPanelSheetLayout();
  const { origin, delivery } = result;
  const target = useFireTarget(
    origin.environmentId,
    delivery.state === "failed" ? origin : delivery.to,
  );
  const title = delivery.to.title || gt`Untitled thread`;
  const destination = fireDestinations(result.deliveries, messages).find(
    (row) => row.id === delivery.id,
  )!;
  const show = delivery.state === "sent" ? delivery.show : undefined;
  const toastId = useRef<string | null>(null);
  const handled = useRef(false);
  const claimed = useRef(false);

  const dismiss = useStableCallback(() => {
    if (toastId.current !== null) toastManager.close(toastId.current);
  });

  const open = useStableCallback(() => {
    dismiss();
    void target.open();
  });
  const publish = useEffectEvent(() => {
    if (toastId.current !== null) return;
    if (!claimed.current) {
      if (seenFireResults(Date.now()).has(result.key)) {
        onDone();
        return;
      }
      rememberFireResult(result.key);
      claimed.current = true;
    }
    const id = toastManager.add({
      title: destination.label,
      type: delivery.state === "failed" ? "warning" : "info",
      timeout: 0,
      description: destination.movable ? (
        <MoveFire inline origin={origin} delivery={destination.movable} onMoved={dismiss} />
      ) : undefined,
      actionProps: { children: gt`Open`, onClick: open },
      data: {
        leadingIcon:
          delivery.state === "failed" ? (
            <TriangleAlertIcon aria-hidden className="size-4 text-destructive" />
          ) : (
            <SendIcon aria-hidden className="size-4 text-muted-foreground" />
          ),
        ...(destination.movable && { actionLayout: "stacked-end" as const }),
        ...(show === undefined && { dismissAfterVisibleMs: VISIBLE_MS }),
      },
      onClose: () => {
        if (toastId.current !== id) return;
        toastId.current = null;
        onDone();
      },
    });
    toastId.current = id;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a superseded delivery must no longer offer to open or move its old target
  useEffect(
    () => () => {
      const id = toastId.current;
      toastId.current = null;
      handled.current = false;
      if (id !== null) toastManager.close(id);
    },
    [],
  );

  const showWhenIdle = useEffectEvent(async () => {
    const id = toastId.current;
    if (!id || !show || handled.current || fireActivity() !== "idle") return;
    handled.current = true;
    const finish = (back?: string) => {
      if (toastId.current !== id) return;
      toastManager.update(id, {
        data: {
          leadingIcon: <SendIcon aria-hidden className="size-4 text-muted-foreground" />,
          ...(destination.movable && { actionLayout: "stacked-end" as const }),
          dismissAfterVisibleMs: VISIBLE_MS,
        },
        ...(back !== undefined && {
          title: gt`Opened ${{ title }}`,
          actionProps: {
            children: gt`Back`,
            onClick: () => {
              dismiss();
              void router.navigate({ href: back });
            },
          },
        }),
      });
    };
    const before = router.state.location;
    const route = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const draft =
      route?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(route.draftId)
        : null;
    const host =
      route?.kind === "server"
        ? route.threadRef
        : draft
          ? { environmentId: draft.environmentId, threadId: draft.threadId }
          : null;
    if (
      isThreadPoppedOut(target.ref) ||
      isThreadRoutePathname(before.pathname, target.ref) ||
      readThreadShell(target.ref)?.source.fired !== undefined
    ) {
      finish();
      return;
    }
    if (show === "beside") {
      if (host && !sheetLayout && !isThreadPoppedOut(host)) {
        const store = useRightPanelStore.getState();
        const request = target.linked
          ? { kind: "linked-thread" as const, target: target.linked }
          : { kind: "thread" as const, target: target.ref };
        store.openProactive(host, request, store.getUserActionRevision(host));
      }
      finish();
      return;
    }
    if (show !== "main") {
      finish();
      return;
    }
    const cancel = target.linked ? null : preserveFocusOnThreadEntry(target.ref);
    try {
      await target.open();
      if (router.state.location.href !== before.href) {
        finish(before.href);
        return;
      }
    } catch {}
    cancel?.();
    finish();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defer an explicit display request until the window is frontmost and its editor is idle
  useEffect(() => {
    if (activity !== "away") publish();
    if (activity === "idle") void showWhenIdle();
  }, [activity]);

  return null;
}
