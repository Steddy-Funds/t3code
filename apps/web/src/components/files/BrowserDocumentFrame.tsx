import { useAtomValue } from "@effect/atom-react";
import {
  type KeybindingCommand,
  type KeybindingShortcut,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingRule,
  type ScopedThreadRef,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";
import {
  composerPanelRelayDocument,
  type FilePreviewScroll,
  filePreviewRestoreScrollMessage,
  isFilePreviewScrollRestored,
  isHtmlRenderComposerPanelError,
  readFilePreviewScroll,
  HTML_RENDER_COLUMN_WIDTH,
  type HtmlRenderShortcut,
  htmlRenderComposerFillLimitMessage,
  htmlRenderShortcutsMessage,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  htmlRenderHeightFollower,
  htmlRenderResult,
  readHtmlRenderComposerFillResult,
  type HtmlRenderCommentPart,
  HTML_RENDER_COMMENT_PART_FRAGMENT,
  readHtmlRenderCommentPart,
  readHtmlRenderContentHeight,
  readHtmlRenderImageRequest,
  readHtmlRenderKeyDown,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import {
  isMacPlatform,
  matchesKeybindingShortcut,
  normalizeEventKey,
} from "@t3tools/shared/keybindings";
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isElectron } from "~/env";
import { FileSurfaceLoading } from "./fileSurfaceChrome";
import { FramedPage, useOpenRequestNotice } from "./FramedPage";
import { createPositionMemory, PreviewPositionKey } from "./previewPosition";
import type { PdfViewState } from "./PdfViewer";

import { useOpenLink } from "~/browser/useOpenLink";
import { useExpandedImages } from "~/components/chat/useExpandedImages";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { type FramedPageControl, useFramedPage } from "~/hooks/useFramedPage";
import { useFileStill } from "~/hooks/useFileStill";
import { useHtmlRenderStill } from "~/hooks/useHtmlRenderStill";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { ruleCanMatch, shortcutConflictKey } from "~/keybindings";
import { readFileStillReport } from "~/lib/fileStill";
import { NO_FOCUS_SCOPES } from "~/lib/focusScopes";
import { observeResize } from "~/lib/observeResize";
import { useOpenIssueLink } from "~/lib/openIssueLink";
import { useOpenChangeRequestLink } from "~/lib/openPullRequestLink";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { readLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";

/**
 * The page reports the keys, and a page script can report any key it likes,
 * so only commands that change what the reader sees are here, never one that
 * changes a thread.
 */
const HTML_RENDER_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "chat.find",
  "preview.find",
  "sidebar.toggle",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "threadPanel.toggle",
  "terminal.toggle",
  "preview.toggle",
  "navigation.back",
  "navigation.forward",
  "thread.previous",
  "thread.next",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
]);

export const isPdfPreviewFile = (path: string): boolean => /\.pdf$/i.test(path);

const PdfViewer = lazy(() => import("./PdfViewer"));

function pdfPageOfAddress(address: string) {
  const fragment = address.split("#", 2)[1] ?? "";
  return Math.max(1, Math.trunc(Number(new URLSearchParams(fragment).get("page"))) || 1) - 1;
}

// The document stays mounted while each revision gets a fresh PDF.js document.
function PdfDocument(props: {
  src: string;
  title: string;
  documentKey: string;
  isLocalFile: boolean;
  threadRef: ScopedThreadRef | undefined;
  actions?: ReactNode;
  saveAs?: string | undefined;
}) {
  const [view, setView] = useState<PdfViewState>(() => ({
    page: pdfPageOfAddress(props.src),
    offset: 0,
    zoom: null,
    left: 0,
  }));
  return (
    <PdfDocumentRevision
      key={props.documentKey}
      src={props.src}
      title={props.title}
      isLocalFile={props.isLocalFile}
      positionKey={props.documentKey}
      initialView={view}
      onViewChange={setView}
      threadRef={props.threadRef}
      actions={props.actions}
      saveAs={props.saveAs}
    />
  );
}

function PdfDocumentRevision(props: {
  src: string;
  title: string;
  isLocalFile: boolean;
  positionKey: string;
  initialView: PdfViewState;
  onViewChange: (view: PdfViewState) => void;
  threadRef: ScopedThreadRef | undefined;
  actions?: ReactNode;
  saveAs?: string | undefined;
}) {
  const openLink = useOpenLink(props.threadRef);
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <PdfViewer
        src={props.src}
        title={props.title}
        isLocalFile={props.isLocalFile}
        positionKey={props.positionKey}
        initialView={props.initialView}
        onViewChange={props.onViewChange}
        onOpenLink={(url, event) => {
          void openLink(url, { event }).catch((cause: unknown) => console.error(cause));
        }}
        actions={props.actions}
        saveAs={props.saveAs}
      />
    </Suspense>
  );
}

/**
 * HTML runs in a sandboxed frame with an opaque origin, so a page cannot reach
 * the app's session or storage. PDFs open in the lazy PDF.js viewer.
 */
export function BrowserDocumentFrame(props: {
  readonly src: string;
  readonly title: string;
  readonly pdf: boolean;
  readonly isLocalFile?: boolean;
  readonly htmlRender?: boolean;
  readonly threadRef?: ScopedThreadRef | undefined;
  /** Stable resource identity and revision; defaults to src for callers that reload on URL changes. */
  readonly documentKey?: string | undefined;
  /** Resource identity without its revision, so PDF reloads can retain the reading position. */
  readonly documentId?: string | undefined;
  readonly pdfActions?: ReactNode;
  readonly pdfSaveAs?: string;
}) {
  const key = props.documentKey ?? props.src;
  return props.pdf ? (
    <PdfDocument
      key={props.documentId ?? key}
      documentKey={key}
      isLocalFile={props.isLocalFile === true || props.src.startsWith("blob:")}
      src={props.src}
      title={props.title}
      threadRef={props.threadRef}
      actions={props.pdfActions}
      saveAs={props.pdfSaveAs}
    />
  ) : props.htmlRender ? (
    <FramedHtmlRender key={key} src={props.src} title={props.title} threadRef={props.threadRef} />
  ) : (
    <FileDocument
      key={props.documentId ?? key}
      documentKey={key}
      src={props.src}
      title={props.title}
    />
  );
}

interface FileDocumentRevision {
  readonly key: string;
  readonly src: string;
}

interface FileDocumentFrames {
  readonly shown: FileDocumentRevision;
  readonly next: FileDocumentRevision | null;
}

// Identity, not key, so a late load from a replaced frame cannot uncover a newer unloaded one.
const showRevision =
  (next: FileDocumentRevision) =>
  (current: FileDocumentFrames): FileDocumentFrames =>
    current.next === next ? { shown: next, next: null } : current;

// A page whose load never fires (a stalled subresource) must not pin the previous revision.
const FILE_DOCUMENT_SWAP_TIMEOUT_MS = 5_000;

const savedScrolls = createPositionMemory<FilePreviewScroll>();

const popoutPosters = new WeakMap<Window, (target: Window, message: unknown) => void>();

/**
 * Preview pages take scroll restores and HTML render shortcuts only from their parent (see
 * FILE_PREVIEW_SCROLL_SCRIPT, which older servers also inject, and the HTML render bootstrap), and a
 * message's source is the window whose code sent it. A pop-out runs no code of its own, so it gets a
 * one-line script that posts for this page.
 */
function postMessageFrom(view: Window, target: Window, message: unknown) {
  let post = view === window ? undefined : popoutPosters.get(view);
  if (view !== window && post === undefined) {
    const script = view.document.createElement("script");
    script.textContent = "window.t3PostMessage=function(t,m){t.postMessage(m,'*')}";
    view.document.head.append(script);
    script.remove();
    const posted: unknown = Reflect.get(view, "t3PostMessage");
    if (typeof posted === "function") {
      post = (to, data) => Reflect.apply(posted, undefined, [to, data]);
      popoutPosters.set(view, post);
    }
  }
  if (post === undefined) target.postMessage(message, "*");
  else post(target, message);
}

// URL renewals keep a revision's first URL, so they do not discard form input or scroll. A new
// revision loads beneath the page on screen, takes its scroll position and replaces it once
// painted, so no blank frame shows and the reader keeps their place.
function FileDocument(props: {
  readonly documentKey: string;
  readonly src: string;
  readonly title: string;
}) {
  const framed = useFramedPage();
  const [frames, setFrames] = useState<FileDocumentFrames>(() => ({
    shown: { key: props.documentKey, src: props.src },
    next: null,
  }));
  if (!framed.live) {
    const { shown } = frames;
    if (frames.next !== null || shown.key !== props.documentKey || shown.src !== props.src) {
      setFrames({ shown: { key: props.documentKey, src: props.src }, next: null });
    }
  } else if ((frames.next ?? frames.shown).key !== props.documentKey) {
    setFrames({
      shown: frames.shown,
      next:
        frames.shown.key === props.documentKey ? null : { key: props.documentKey, src: props.src },
    });
  }
  const view = useOwnerWindow();
  const { next } = frames;
  const shownFrame = useRef<HTMLIFrameElement>(null);
  const nextFrame = useRef<HTMLIFrameElement>(null);
  const positionKey = useContext(PreviewPositionKey);
  // The page reports its scroll position (see FILE_PREVIEW_SCROLL_SCRIPT); the next revision
  // scrolls there before it is uncovered, and a remount scrolls there once its page loads.
  const [saved] = useState(() => savedScrolls.get(positionKey) ?? null);
  const scroll = useRef(saved);
  const isPlaced = useRef(false);
  const showOpenRequestNotice = useOpenRequestNotice();
  const drawnSrc = useFileStill(props.documentKey, props.src);
  const [copy, setCopy] = useState({ src: drawnSrc, timesReplaced: 0 });
  if (copy.src !== drawnSrc) setCopy({ src: drawnSrc, timesReplaced: 0 });
  const stillSrc = copy.timesReplaced > 1 ? null : drawnSrc;
  const replaceCopy = () =>
    setCopy((current) =>
      current.src === copy.src && current.timesReplaced === copy.timesReplaced
        ? { ...current, timesReplaced: current.timesReplaced + 1 }
        : current,
    );
  const loadedCopies = useRef(new WeakMap<HTMLIFrameElement, string>());
  const scrollFrame = (frame: HTMLIFrameElement | null, to: FilePreviewScroll | null) => {
    const page = frame?.contentWindow;
    if (page && to !== null) postMessageFrom(view, page, filePreviewRestoreScrollMessage(to));
  };
  // Two frames let the browser paint the incoming page before it is uncovered.
  const reveal = (revision: FileDocumentRevision) =>
    view.requestAnimationFrame(() =>
      view.requestAnimationFrame(() => setFrames(showRevision(revision))),
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a page that was taken out of the document scrolls back once it loads again
  useLayoutEffect(() => {
    if (!framed.live) isPlaced.current = false;
  }, [framed.live]);
  const onFrameMessage = useEffectEvent((event: MessageEvent) => {
    const position = readFilePreviewScroll(event.data);
    const still = framed.still();
    if (still !== null && stillSrc !== null && event.source === still.contentWindow) {
      const report = readFileStillReport(event.data, stillSrc);
      if (report === "open") {
        if (!framed.enter()) showOpenRequestNotice();
      } else if (report === "left") {
        replaceCopy();
      } else if (position !== undefined && !framed.live) {
        scroll.current = position;
        savedScrolls.set(positionKey, position);
      }
    } else if (position !== undefined) {
      if (event.source === shownFrame.current?.contentWindow) {
        scroll.current = position;
        isPlaced.current = true;
        savedScrolls.set(positionKey, position);
        scrollFrame(still, position);
      }
    } else if (
      next !== null &&
      event.source === nextFrame.current?.contentWindow &&
      isFilePreviewScrollRestored(event.data)
    ) {
      reveal(next);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the frames' scroll reports
  useEffect(() => {
    const onMessage = (event: MessageEvent) => onFrameMessage(event);
    view.addEventListener("message", onMessage);
    return () => view.removeEventListener("message", onMessage);
  }, [view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- swaps in a revision whose load event never arrives
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setFrames(showRevision(next)), FILE_DOCUMENT_SWAP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [next]);
  // The shown frame stays last so it paints on top and is never moved, which would reload it.
  return (
    <FramedPage
      page={framed}
      title={props.title}
      still={
        stillSrc === null
          ? null
          : {
              src: stillSrc,
              background: "Canvas",
              scrolls: {
                frameKey: copy.timesReplaced,
                onLoad: (frame) => {
                  if (loadedCopies.current.get(frame) === stillSrc) return replaceCopy();
                  loadedCopies.current.set(frame, stillSrc);
                  scrollFrame(frame, scroll.current);
                },
              },
            }
      }
      className="min-h-0 min-w-0 flex-1"
    >
      {[next, frames.shown].map((revision) =>
        revision === null ? null : (
          <FileDocumentFrame
            key={revision.key}
            frameRef={revision === next ? nextFrame : shownFrame}
            attach={framed.attach}
            src={revision.src}
            title={props.title}
            incoming={revision === next}
            onLoad={(frame) => {
              if (revision === next) {
                if (scroll.current === null) reveal(revision);
                else scrollFrame(frame, scroll.current);
              } else if (!isPlaced.current) {
                scrollFrame(frame, scroll.current);
              }
              isPlaced.current = true;
            }}
          />
        ),
      )}
    </FramedPage>
  );
}

function FileDocumentFrame(props: {
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly attach: FramedPageControl["attach"];
  readonly src: string;
  readonly title: string;
  readonly incoming: boolean;
  readonly onLoad: (frame: HTMLIFrameElement) => void;
}) {
  const { attach, frameRef, incoming } = props;
  const ownRef = useRef<HTMLIFrameElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the mounted frame to its window's focus guard
  useLayoutEffect(() => {
    const frame = ownRef.current;
    return frame === null ? undefined : attach(frame, incoming);
  }, [attach, incoming]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows this frame from the incoming place to the shown one without remounting it
  useLayoutEffect(() => {
    const frame = ownRef.current;
    frameRef.current = frame;
    return () => {
      if (frameRef.current === frame) frameRef.current = null;
    };
  }, [frameRef]);
  return (
    <iframe
      ref={ownRef}
      src={props.src}
      title={props.title}
      className="absolute inset-0 size-full border-0"
      style={{ backgroundColor: "Canvas" }}
      sandbox="allow-scripts allow-forms allow-popups allow-downloads"
      inert={incoming}
      aria-hidden={incoming ? true : undefined}
      onLoad={(event) => props.onLoad(event.currentTarget)}
    />
  );
}

function FramedHtmlRender(props: {
  readonly src: string;
  readonly title: string;
  readonly threadRef: ScopedThreadRef | undefined;
}) {
  const page = useFramedPage();
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  const still = useHtmlRenderStill(props.src, props.src, width);
  const { expandImages, expandedImages } = useExpandedImages();
  return (
    <div ref={observeBox} className="flex min-h-0 flex-1">
      <FramedPage page={page} title={props.title} still={still} className="min-w-0 flex-1">
        <HtmlRenderDocument
          frameRef={page.frameRef}
          src={props.src}
          title={props.title}
          threadRef={props.threadRef}
          className="block size-full"
          onExpandImages={expandImages}
        />
      </FramedPage>
      {expandedImages}
    </div>
  );
}

/** Keep the initial URL while mounted; re-signing must not reload the page. */
function resolveComposerPanelUrl(base: string, baseHref: string): string {
  try {
    return new URL(base, baseHref).href;
  } catch {
    return base;
  }
}

export function HtmlRenderDocument(props: {
  readonly src: string;
  readonly title: string;
  readonly frameRef?: React.RefObject<HTMLIFrameElement | null>;
  readonly className?: string;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onContentHeight?: (height: number) => void;
  readonly onUnhandledEscape?: () => void;
  readonly onComposerFill?: ((text: string) => void) | undefined;
  readonly onComposerFillRefused?: (() => void) | undefined;
  readonly maxComposerFillChars?: number | undefined;
  readonly onCommentPart?: ((context: HtmlRenderCommentPart) => void) | undefined;
  readonly onLoadError?: (() => void) | undefined;
  /** Keeps the page's scrollIntoView calls from scrolling the host, for frames inline in the chat. */
  readonly containScroll?: boolean | undefined;
  readonly onExpandImages?: (images: ExpandedImagePreview) => void;
}) {
  const theme = useHtmlRenderTheme();
  const ownerWindow = useOwnerWindow();
  const internalFrameRef = useRef<HTMLIFrameElement>(null);
  const frameRef = props.frameRef ?? internalFrameRef;
  const isComposerPanel = props.onComposerFill !== undefined;
  const trackPageInput = isComposerPanel || props.onCommentPart !== undefined;
  const [frameSource] = useState<{ readonly src?: string; readonly srcDoc?: string }>(() => {
    const base = props.src.split("#", 1)[0] ?? "";
    const fragments = `${htmlRenderThemeFragment(theme)}${props.containScroll ? HTML_RENDER_CONTAIN_SCROLL_FRAGMENT : ""}${props.onCommentPart ? HTML_RENDER_COMMENT_PART_FRAGMENT : ""}`;
    if (!isComposerPanel) return { src: `${base}${fragments}` };
    const resolved = resolveComposerPanelUrl(base, ownerWindow.location.href);
    return {
      srcDoc: composerPanelRelayDocument(`${resolved}${fragments}`, {
        title: props.title,
        appearance: theme.appearance,
        ...(props.maxComposerFillChars !== undefined
          ? { maxFillChars: props.maxComposerFillChars }
          : {}),
      }),
    };
  });
  const [loaded, setLoaded] = useState(false);
  const [followHeight] = useState(htmlRenderHeightFollower);
  const postTheme = () => {
    const frame = frameRef.current;
    const page = frame?.contentWindow;
    if (!frame || !page) return;
    postMessageFrom(frame.ownerDocument.defaultView ?? window, page, htmlRenderThemeMessage(theme));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts the current theme to the sandboxed iframe's window
  useEffect(postTheme, [theme]);
  const { maxComposerFillChars } = props;
  const postMaxFillChars = () => {
    if (!isComposerPanel || maxComposerFillChars === undefined) return;
    const frame = frameRef.current;
    const page = frame?.contentWindow;
    if (!frame || !page) return;
    postMessageFrom(
      frame.ownerDocument.defaultView ?? window,
      page,
      htmlRenderComposerFillLimitMessage(maxComposerFillChars),
    );
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts the remaining reply character budget to the sandboxed composer panel
  useEffect(postMaxFillChars, [isComposerPanel, maxComposerFillChars]);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const environmentKeybindings = useAtomValue(
    serverEnvironment.configValueAtom(props.threadRef?.environmentId ?? null),
    (config) => config?.keybindings,
  );
  // Replay only Cmd/Ctrl chords exclusive to allowed commands regardless of when; live resolution could
  // otherwise type in the composer.
  const mac = isMacPlatform(navigator.platform);
  const resolve = (shortcut: KeybindingShortcut): HtmlRenderShortcut => ({
    key: shortcut.key,
    metaKey: shortcut.metaKey || (shortcut.modKey && mac),
    ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
    shiftKey: shortcut.shiftKey,
    altKey: shortcut.altKey,
  });
  // A frame is never a focus scope, and a browser tab is never the desktop app: a rule that
  // needs either cannot run on a replayed key, so the page keeps that key.
  const reachable = (binding: ResolvedKeybindingRule) =>
    ruleCanMatch(binding, { ...NO_FOCUS_SCOPES, isDesktop: isElectron, isWeb: !isElectron });
  const blocked = [...keybindings, ...(environmentKeybindings ?? [])]
    .filter((binding) => !HTML_RENDER_SHORTCUT_COMMANDS.has(binding.command) && reachable(binding))
    .map((binding) => resolve(binding.shortcut));
  const shortcutsByKey = new Map<string, HtmlRenderShortcut>();
  for (const { command, shortcut } of keybindings.filter(reachable)) {
    if (
      HTML_RENDER_SHORTCUT_COMMANDS.has(command) &&
      (shortcut.metaKey || shortcut.ctrlKey || shortcut.modKey)
    ) {
      shortcutsByKey.set(shortcutConflictKey(shortcut), resolve(shortcut));
    }
  }
  const shortcuts = [...shortcutsByKey.values()];
  const postShortcuts = () => {
    if (isComposerPanel) return;
    const frame = frameRef.current;
    const page = frame?.contentWindow;
    if (!frame || !page) return;
    postMessageFrom(
      frame.ownerDocument.defaultView ?? window,
      page,
      htmlRenderShortcutsMessage(shortcuts, blocked),
    );
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts allowed and blocked shortcuts to the sandboxed iframe's window
  useEffect(postShortcuts, [blocked, isComposerPanel, shortcuts]);
  // Pages can forge key/code pairs; reject pairs matching other bindings and require named keys to match the
  // shortcut.
  const isShortcut = useEffectEvent(
    (key: NonNullable<ReturnType<typeof readHtmlRenderKeyDown>>) => {
      const matches = (shortcut: HtmlRenderShortcut) =>
        matchesKeybindingShortcut(key, { ...shortcut, modKey: false }, navigator.platform);
      const allowed = shortcuts.filter(matches);
      return (
        allowed.length > 0 &&
        !blocked.some(matches) &&
        (key.key.length === 1 ||
          key.key === "Dead" ||
          allowed.some((shortcut) => shortcut.key === normalizeEventKey(key.key)))
      );
    },
  );
  const openChangeRequestLink = useOpenChangeRequestLink(props.threadRef);
  const openIssueLink = useOpenIssueLink(props.threadRef);
  const openLink = useOpenLink(props.threadRef);
  const open = useEffectEvent((url: string, modifiers: { metaKey: boolean; ctrlKey: boolean }) => {
    if (modifiers.metaKey || modifiers.ctrlKey) {
      void readLocalApi()
        ?.shell.openExternal(url)
        .catch((cause: unknown) => console.error(cause));
      return;
    }
    const event = {
      ...modifiers,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    };
    if (
      props.threadRef !== undefined &&
      (openChangeRequestLink(event, url, undefined, props.threadRef.environmentId) ||
        openIssueLink(event, url, props.threadRef.environmentId))
    ) {
      return;
    }
    void openLink(url, { event: modifiers }).catch((cause: unknown) => console.error(cause));
  });
  // Links, keys and images require frame focus and recent reader activity, which includes the
  // click that opened the page.
  const pointerOverFrameRef = useRef(false);
  const frameInteractedRef = useRef(false);
  const lastHostPointerDownAtRef = useRef(-Infinity);
  const lastTabRef = useRef<{ readonly event: KeyboardEvent; readonly at: number } | null>(null);
  const loadedOnceRef = useRef(false);
  const navigatedRef = useRef(false);
  const onFrameMessage = useEffectEvent((frame: HTMLIFrameElement, event: MessageEvent) => {
    if (isComposerPanel && navigatedRef.current) return;
    if (isComposerPanel && isHtmlRenderComposerPanelError(event.data)) {
      navigatedRef.current = true;
      props.onLoadError?.();
      return;
    }
    const height = readHtmlRenderContentHeight(event.data);
    if (height !== undefined) {
      props.onContentHeight?.(followHeight(height, event.timeStamp));
      return;
    }
    if (frame.ownerDocument.activeElement !== frame) return;
    const view = frame.ownerDocument.defaultView ?? window;
    if (props.onComposerFill !== undefined) {
      if (!view.navigator.userActivation?.isActive) return;
      const hoverCapable = view.matchMedia?.("(hover: hover)").matches ?? false;
      const pointerOnFrame =
        hoverCapable && (pointerOverFrameRef.current || frame.matches(":hover"));
      if (!frameInteractedRef.current && !pointerOnFrame) {
        return;
      }
      const fill = readHtmlRenderComposerFillResult(event.data);
      if (fill?.status === "accepted") props.onComposerFill(fill.text);
      else if (fill?.status === "refused") props.onComposerFillRefused?.();
      return;
    }
    const key = readHtmlRenderKeyDown(event.data);
    // Escape does not grant transient user activation.
    if (key?.key === "Escape") {
      props.onUnhandledEscape?.();
      return;
    }
    if (view.navigator.userActivation?.isActive === false) return;
    if (props.onCommentPart !== undefined) {
      const context = readHtmlRenderCommentPart(event.data);
      if (context !== undefined) {
        const hoverCapable = view.matchMedia?.("(hover: hover)").matches ?? false;
        if (
          !hoverCapable ||
          pointerOverFrameRef.current ||
          frame.matches(":hover") ||
          frameInteractedRef.current
        ) {
          props.onCommentPart(context);
        }
        return;
      }
    }
    const linkRequest = readHtmlRenderLinkRequest(event.data);
    if (linkRequest !== undefined) {
      open(linkRequest.url, linkRequest);
      frame.contentWindow?.postMessage(htmlRenderResult(linkRequest.id), "*");
      return;
    }
    if (key !== undefined) {
      if (isShortcut(key)) {
        frame.dispatchEvent(
          new view.KeyboardEvent("keydown", { ...key, view, bubbles: true, cancelable: true }),
        );
      }
      return;
    }
    const imageRequest = readHtmlRenderImageRequest(event.data);
    if (imageRequest !== undefined) {
      props.onExpandImages?.({ images: [...imageRequest.images], index: imageRequest.index });
    }
  });
  // Attach at commit because a fast page may post its initial height before passive effects run.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a window message listener for the iframe at commit, before its first height post
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source === frame.contentWindow) onFrameMessage(frame, event);
    };
    const onPointerEnter = () => {
      pointerOverFrameRef.current = true;
    };
    const onPointerLeave = () => {
      pointerOverFrameRef.current = false;
    };
    // A frame in a thread pop-out posts to the pop-out's window.
    const doc = frame.ownerDocument;
    const view = doc.defaultView ?? window;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isTrusted &&
        event.key === "Tab" &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        lastTabRef.current = { event, at: view.performance.now() };
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.isTrusted && event.target !== frame) {
        lastHostPointerDownAtRef.current = view.performance.now();
        frameInteractedRef.current = false;
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target !== frame) {
        frameInteractedRef.current = false;
      }
    };
    const onWindowBlur = () => {
      if (doc.activeElement !== frame) return;
      const now = view.performance.now();
      const lastTab = lastTabRef.current;
      const tabbedIn =
        lastTab !== null && !lastTab.event.defaultPrevented && now - lastTab.at < 250;
      const hoverCapable = view.matchMedia?.("(hover: hover)").matches ?? false;
      const pointerIn = hoverCapable
        ? pointerOverFrameRef.current || frame.matches(":hover")
        : now - lastHostPointerDownAtRef.current >= 250;
      if (tabbedIn || pointerIn) {
        frameInteractedRef.current = true;
      }
    };
    const onWindowFocus = () => {
      frameInteractedRef.current = false;
    };
    view.addEventListener("message", onMessage);
    if (trackPageInput) {
      frame.addEventListener("pointerenter", onPointerEnter);
      frame.addEventListener("pointerleave", onPointerLeave);
      view.addEventListener("keydown", onKeyDown, true);
      doc.addEventListener("pointerdown", onPointerDown, true);
      doc.addEventListener("focusin", onFocusIn);
      view.addEventListener("blur", onWindowBlur);
      view.addEventListener("focus", onWindowFocus);
    }
    return () => {
      view.removeEventListener("message", onMessage);
      if (trackPageInput) {
        frame.removeEventListener("pointerenter", onPointerEnter);
        frame.removeEventListener("pointerleave", onPointerLeave);
        view.removeEventListener("keydown", onKeyDown, true);
        doc.removeEventListener("pointerdown", onPointerDown, true);
        doc.removeEventListener("focusin", onFocusIn);
        view.removeEventListener("blur", onWindowBlur);
        view.removeEventListener("focus", onWindowFocus);
      }
    };
  }, [frameRef, trackPageInput]);
  return (
    <iframe
      ref={frameRef}
      src={frameSource.src}
      srcDoc={frameSource.srcDoc}
      title={props.title}
      // Never allow-same-origin: the opaque origin keeps the page out of the app's session.
      sandbox={isComposerPanel ? "allow-scripts" : "allow-scripts allow-forms"}
      referrerPolicy={isComposerPanel ? "no-referrer" : undefined}
      // Lets a page's video or image viewer take the screen.
      allow={isComposerPanel ? undefined : "fullscreen"}
      loading={props.onUnhandledEscape !== undefined || isComposerPanel ? "eager" : "lazy"}
      onError={props.onLoadError}
      onLoad={(event) => {
        if (isComposerPanel) {
          if (loadedOnceRef.current) {
            navigatedRef.current = true;
            props.onLoadError?.();
            return;
          }
          loadedOnceRef.current = true;
        }
        setLoaded(true);
        const frame = event.currentTarget;
        // A navigation can leave the frame element focused while keys still go to the old document.
        if (props.onUnhandledEscape !== undefined && frame.ownerDocument.activeElement === frame) {
          frame.contentWindow?.focus();
        }
        // Covers a theme change that landed while the page was loading.
        postTheme();
        postMaxFillChars();
        postShortcuts();
      }}
      // Match the blank document's scheme to avoid dark-mode white flashes, then follow the app after load.
      className={cn("border-0", !isComposerPanel && "scheme-light", props.className)}
      style={loaded || isComposerPanel ? { colorScheme: theme.appearance } : undefined}
    />
  );
}
