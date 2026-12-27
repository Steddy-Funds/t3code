import { mSource, msg } from "gt-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type FireView,
  MailId,
  MessageId,
  type ScopedThreadRef,
  ThreadId,
  type ThreadPlace,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";

import { useCommandPaletteStore } from "~/commandPaletteStore";
import { readLoadedMail } from "~/components/mailbox/mailDraft";
import {
  getAppModalReturnThreadTarget,
  isAppModalPage,
} from "~/components/sidebar/mainAppLocation";
import { useComposerDraftStore } from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  type RightPanelSurface,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { mailboxStateAtom } from "~/state/mailbox";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import { resolveThreadRouteTarget } from "~/threadRoutes";

type FireRouter = {
  readonly state: {
    readonly matches: ReadonlyArray<{ readonly params: Record<string, string | undefined> }>;
    readonly location: { readonly pathname: string };
  };
};

export type SavedSelection =
  | { readonly kind: "text"; readonly start: number; readonly end: number }
  | { readonly kind: "range"; readonly range: Range };

let router: FireRouter | undefined;
let lastLink: FireView["lastLink"] = null;
let paletteView: ViewContextRecord | undefined;
let paletteSelection: SavedSelection | undefined;

export function captureSelection(element: Element | null): SavedSelection | undefined {
  if (!element) return undefined;
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
    if (element.selectionStart === null || element.selectionEnd === null) return undefined;
    return { kind: "text", start: element.selectionStart, end: element.selectionEnd };
  }
  const selection = element.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return undefined;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) {
    return undefined;
  }
  return { kind: "range", range: range.cloneRange() };
}

export function restoreSelection(element: HTMLElement, saved: SavedSelection): void {
  if (saved.kind === "text") {
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      element.setSelectionRange(saved.start, saved.end);
    }
    return;
  }
  if (
    !element.contains(saved.range.startContainer) ||
    !element.contains(saved.range.endContainer)
  ) {
    return;
  }
  const selection = element.ownerDocument.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(saved.range.cloneRange());
}

function mainRoute() {
  const params: Record<string, string | undefined> = router?.state.matches.at(-1)?.params ?? {};
  const path = router?.state.location.pathname ?? window.location.pathname;
  const target = isAppModalPage(path)
    ? getAppModalReturnThreadTarget()
    : resolveThreadRouteTarget(params);
  const linked =
    params.linkedThreadId && params.linkedEnvironmentId
      ? {
          environmentId: EnvironmentId.make(params.linkedEnvironmentId),
          threadId: ThreadId.make(params.linkedThreadId),
        }
      : null;
  const ref = target?.kind === "server" ? target.threadRef : linked;
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftThread(target.draftId)
      : null;
  const page =
    !isAppModalPage(path) && ref ? "thread" : draft ? "draft" : path.split("/")[1] || "home";
  const panelRef =
    ref ??
    (draft
      ? { environmentId: draft.environmentId, threadId: draft.threadId }
      : page === "pull-requests"
        ? PULL_REQUESTS_PANEL_REF
        : page === "issues"
          ? ISSUES_PANEL_REF
          : null);
  return { ref, page, panelRef, mailId: params.mailId ? MailId.make(params.mailId) : null };
}

function mailInView(mailId: MailId | null): FireView["mail"] {
  if (!mailId) return null;
  const state = appAtomRegistry.get(mailboxStateAtom);
  if (state.state !== "ready") return undefined;
  const mail =
    state.view.mails.find((item) => item.id === mailId) ??
    readLoadedMail({ environmentId: state.environmentId, mailId });
  if (!mail) return undefined;
  const { environmentId, thread } = mail.origin.claimed;
  return {
    mailId,
    title: mail.title,
    ...(thread ? { from: place({ environmentId, threadId: thread.threadId }, thread.title) } : {}),
  };
}

function place({ environmentId, threadId }: ScopedThreadRef, title?: string | null): ThreadPlace {
  return {
    environmentId,
    threadId,
    title: title ?? readThreadShell({ environmentId, threadId })?.title ?? "",
  };
}

function visible(element: HTMLElement, within?: DOMRect) {
  if (element.closest('[hidden], [data-closed], [data-slot="sidebar"][data-state="collapsed"]'))
    return false;
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView ?? window;
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.right > Math.max(0, within?.left ?? 0) &&
    rect.left < Math.min(view.innerWidth, within?.right ?? Infinity) &&
    rect.bottom > Math.max(0, within?.top ?? 0) &&
    rect.top < Math.min(view.innerHeight, within?.bottom ?? Infinity)
  );
}

function threadInView(doc: Document, ref: ScopedThreadRef | null): FireView["thread"] {
  if (!ref) return null;
  const key = CSS.escape(scopedThreadKey(ref));
  const viewport = doc.querySelector<HTMLElement>(`[data-thread-find-key="${key}"]`);
  if (!viewport) {
    return doc.querySelector(`[data-timeline-empty="${key}"]`) ||
      doc.querySelector('[data-timeline-loading="false"]')
      ? { ...place(ref), atEnd: true, messageIds: [], startsWith: "" }
      : undefined;
  }
  const scroller = viewport.querySelector<HTMLElement>(".messages-timeline-scroll") ?? viewport;
  const bounds = scroller.getBoundingClientRect();
  const overlay = viewport
    .closest("[data-chat-column-maximized-away]")
    ?.querySelector("[data-chat-composer-overlay]");
  if (overlay && overlay.getBoundingClientRect().top > bounds.top) {
    bounds.height = Math.min(bounds.height, overlay.getBoundingClientRect().top - bounds.top);
  }
  const rows = Array.from(viewport.querySelectorAll<HTMLElement>("[data-message-id]"))
    .filter((row) => visible(row, bounds))
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  const first = rows[0];
  const snippet = first?.querySelector<HTMLElement>("[data-thread-find-text]") ?? first;
  return {
    ...place(ref),
    atEnd: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1,
    messageIds: [...new Set(rows.map((row) => MessageId.make(row.dataset.messageId!)))],
    startsWith: snippet?.innerText.trim().replace(/\s+/g, " ").slice(0, 160) ?? "",
  };
}

function focusIn(doc: Document): FireView["focus"] {
  const active = doc.activeElement;
  if (!active || active === doc.body) return null;
  if (active.closest('[data-terminal-owner], [data-workspace-area="terminal"]')) return "terminal";
  if (active.closest('[data-workspace-area="panel"], [data-side-chat-pane]')) return "side";
  if (active.closest('[data-workspace-area="sidebar"], [data-sidebar-row]')) return "sidebar";
  if (active.closest('[data-workspace-area="composer"]')) return "composer";
  if (active.closest('[data-thread-find-key], [data-workspace-area="conversation"]'))
    return "timeline";
  return "other";
}

function panelDescription(surface: RightPanelSurface) {
  switch (surface.kind) {
    case "file":
      return surface.relativePath;
    case "preview":
      return mSource(msg("Browser"));
    case "linked-thread":
      return surface.title ?? surface.label;
    case "pull-request":
      return `${surface.repository} #${surface.number}`;
    case "issue":
      return surface.key;
    case "workflow-run":
      return surface.title;
    default:
      return surface.kind[0]!.toUpperCase() + surface.kind.slice(1).replaceAll("-", " ");
  }
}

function threadsInView(main: ScopedThreadRef | null, side: ThreadPlace | null) {
  const threads: Array<NonNullable<FireView["threadsInView"]>[number]> = [];
  const seen = new Set<string>();
  function add(ref: ThreadPlace, where: (typeof threads)[number]["where"]) {
    const key = scopedThreadKey(ref);
    if (seen.has(key)) return;
    threads.push({ ...ref, where });
    seen.add(key);
  }
  const { popouts } = useThreadPopoutStore.getState();
  if (main && !popouts.some((popout) => popout.key === scopedThreadKey(main)))
    add(place(main), "main");
  if (side) add(side, "side");
  for (const popout of popouts) if (!popout.window.closed) add(place(popout.threadRef), "window");
  for (const row of document.querySelectorAll<HTMLElement>("[data-thread-item]")) {
    const clip = row.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
    if (!visible(row, clip)) continue;
    const thread = parseScopedThreadKey(row.dataset.threadItem!);
    if (thread && !seen.has(scopedThreadKey(thread))) add(place(thread), "sidebar");
  }
  return threads;
}

export function takeView(inFront?: boolean): ViewContextRecord {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  const popout = popouts.find((item) => !item.window.closed && item.key === workingKey);
  const doc = popout?.window.document ?? document;
  const route = mainRoute();
  const panelRef = popout?.threadRef ?? route.panelRef;
  const ref = popout?.threadRef ?? route.ref;
  const mailId = popout ? null : route.mailId;
  const focus = focusIn(doc);
  const panels = useRightPanelStore.getState().byThreadKey;
  const panel = selectThreadRightPanelState(panels, panelRef);
  const surface = selectActiveRightPanelSurface(panels, panelRef);
  const side =
    surface?.kind === "thread" && panelRef
      ? place({ environmentId: panelRef.environmentId, threadId: surface.threadId })
      : surface?.kind === "linked-thread"
        ? place(surface, surface.title)
        : null;
  const sideFocused =
    focus === "side" || !!doc.activeElement?.closest('[data-workspace-area="panel"]');
  const terminal = selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    panelRef,
  );
  const thread = mailId ? null : threadInView(doc, sideFocused && side ? side : ref);
  const mail = mailInView(mailId);
  const threads = threadsInView(route.ref, side);
  const payload: FireView = {
    takenAt: new Date().toISOString(),
    client: window.desktopBridge ? "desktop" : "web",
    inFront: inFront ?? doc.hasFocus(),
    page: popout ? "thread" : route.page,
    focus,
    ...(thread !== undefined ? { thread } : {}),
    ...(mail !== undefined ? { mail } : {}),
    threadsInView: threads,
    side: surface
      ? {
          focused: sideFocused,
          fullScreen: panel.maximized === true,
          showing: side?.title || panelDescription(surface),
        }
      : null,
    terminal:
      terminal.terminalOpen || surface?.kind === "terminal"
        ? { focused: focus === "terminal" }
        : null,
    lastLink,
  };
  let remaining = 64_000 - JSON.stringify({ ...payload, threadsInView: [] }).length;
  for (const [index, item] of threads.entries()) {
    remaining -= JSON.stringify(item).length + (index === 0 ? 0 : 1);
    if (remaining < 0) {
      threads.length = index;
      break;
    }
  }
  return {
    version: 1,
    kind: "view",
    contextId: toKindScopedComposerContextId("view", randomUUID()),
    label: (mail?.title || thread?.title || "T3 Code").slice(0, 200),
    payload,
  };
}

export function viewBeforePalette(): ViewContextRecord {
  return paletteView ?? takeView();
}

export function selectionBeforePalette(): SavedSelection | undefined {
  return paletteSelection;
}

export function observeFireView(
  activeRouter: FireRouter,
  listenKeys?: (doc: Document) => () => void,
) {
  router = activeRouter;
  const onLink = (event: MouseEvent) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    const anchor = event
      .composedPath()
      .find(
        (node): node is HTMLAnchorElement => node instanceof Element && node.matches("a[href]"),
      );
    if (!anchor || !/^(https?:|t3-thread:)$/.test(anchor.protocol)) return;
    const timeline = anchor.closest<HTMLElement>("[data-thread-find-key]");
    const thread = timeline ? parseScopedThreadKey(timeline.dataset.threadFindKey!) : null;
    lastLink = {
      url: anchor.href.slice(0, 2048),
      at: new Date().toISOString(),
      ...(thread ? { in: thread } : {}),
    };
  };
  const docs = new Map<Document, () => void>();
  const watch = () => {
    const next = new Set([
      document,
      ...useThreadPopoutStore
        .getState()
        .popouts.filter((item) => !item.window.closed)
        .map((item) => item.window.document),
    ]);
    for (const [doc, stop] of docs) {
      if (next.has(doc)) continue;
      stop();
      docs.delete(doc);
    }
    for (const doc of next) {
      if (docs.has(doc)) continue;
      doc.addEventListener("click", onLink, true);
      doc.addEventListener("auxclick", onLink, true);
      const stopKeys = listenKeys?.(doc);
      docs.set(doc, () => {
        stopKeys?.();
        doc.removeEventListener("click", onLink, true);
        doc.removeEventListener("auxclick", onLink, true);
      });
    }
  };
  watch();
  const stopWindows = useThreadPopoutStore.subscribe(watch);
  const stopPalette = useCommandPaletteStore.subscribe((next, prev) => {
    if (next.open && !prev.open) {
      paletteView = takeView();
      paletteSelection = captureSelection(document.activeElement);
    }
  });
  return () => {
    stopWindows();
    stopPalette();
    for (const stop of docs.values()) stop();
    router = undefined;
    lastLink = null;
    paletteView = undefined;
    paletteSelection = undefined;
  };
}
