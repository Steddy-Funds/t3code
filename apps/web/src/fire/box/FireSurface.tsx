import type { DesktopBridge } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DialogWindow } from "~/components/DialogWindow";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { PortalContainerContext } from "~/components/ui/portal-container";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { makeNodesWithThisDocument, mirrorDocumentStyles, stylesLoaded } from "~/threadPopoutStore";
import { restoreSelection, type SavedSelection } from "../view";
import { listenForFireKeys } from "./index";

const PANEL_NAME = "t3-fire-panel";
const PANEL_WIDTH = 608;

type PanelSession = {
  readonly child: Window;
  readonly mount: HTMLDivElement;
  readonly width: number;
  readonly bridge: Required<
    Pick<DesktopBridge, "showFirePanel" | "resizeFirePanel" | "hideFirePanel">
  >;
};

let panel: PanelSession | undefined;
let activePanelSurfaces = 0;

export async function prepareFirePanel(title: string): Promise<PanelSession | undefined> {
  const bridge = window.desktopBridge;
  if (
    !bridge?.allowFirePanel ||
    !bridge.showFirePanel ||
    !bridge.resizeFirePanel ||
    !bridge.hideFirePanel
  )
    return;
  if (panel && !panel.child.closed) {
    panel.child.document.title = title;
    return panel;
  }
  try {
    await bridge.allowFirePanel(PANEL_NAME);
    const child = window.open("about:blank", PANEL_NAME);
    if (!child) return;
    child.document.title = title;
    makeNodesWithThisDocument(child.document);
    const stopStyles = mirrorDocumentStyles(child.document);
    const stopKeys = listenForFireKeys(child.document);
    const mount = document.createElement("div");
    child.document.body.appendChild(mount);
    child.addEventListener(
      "pagehide",
      () => {
        stopStyles();
        stopKeys();
        if (panel?.child === child) panel = undefined;
      },
      { once: true },
    );
    await stylesLoaded(child.document);
    if (child.closed) return;
    panel = {
      child,
      mount,
      width: Math.min(PANEL_WIDTH, child.screen.availWidth),
      bridge: {
        showFirePanel: bridge.showFirePanel,
        resizeFirePanel: bridge.resizeFirePanel,
        hideFirePanel: bridge.hideFirePanel,
      },
    };
    return panel;
  } catch {
    return undefined;
  }
}

export function FireSurface(props: {
  readonly panel: PanelSession | undefined;
  readonly opener: HTMLElement | undefined;
  readonly openerSelection?: SavedSelection | undefined;
  readonly presentation: number;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onClose: () => void;
  readonly children: (native: boolean) => ReactNode;
}) {
  const gt = useGT();
  const [failed, setFailed] = useState(false);
  const current = failed ? undefined : props.panel;
  const { presentation, textareaRef } = props;
  const onClose = useStableCallback(props.onClose);
  const surface = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop panel follows the size of its portaled contents
  useLayoutEffect(() => {
    const element = surface.current;
    if (!current || !element) return;
    const { bridge, width, child } = current;
    let lastHeight = 0;
    let observe: (() => void) | undefined;
    let active = true;
    const measure = () => Math.ceil(element.getBoundingClientRect().height);
    const resize = () => {
      const height = measure();
      if (!active || !height || height === lastHeight) return;
      lastHeight = height;
      void bridge.resizeFirePanel(PANEL_NAME, { width, height }).catch(() => {
        if (active) setFailed(true);
      });
    };
    child.addEventListener("pagehide", onClose);
    queueMicrotask(() => {
      if (!active) return;
      lastHeight = measure();
      void bridge
        .showFirePanel(PANEL_NAME, { width, height: lastHeight })
        .then(() => {
          if (!active) return;
          observe = observeResize(element, resize);
          const field = textareaRef.current;
          field?.focus({ preventScroll: true });
          if (field && presentation === 1)
            field.setSelectionRange(field.value.length, field.value.length);
        })
        .catch(() => {
          if (active) setFailed(true);
        });
    });
    return () => {
      active = false;
      observe?.();
      child.removeEventListener("pagehide", onClose);
    };
  }, [current, onClose, presentation, textareaRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the native window only when no mounted FireSurface owns it (switching via New keeps it visible)
  useLayoutEffect(() => {
    if (!current) return;
    activePanelSurfaces += 1;
    return () => {
      activePanelSurfaces -= 1;
      queueMicrotask(() => {
        if (activePanelSurfaces === 0 && !current.child.closed) {
          void current.bridge.hideFirePanel(PANEL_NAME).catch(() => {});
        }
      });
    };
  }, [current]);

  if (current) {
    return createPortal(
      <OwnerWindowContext value={current.child}>
        <PortalContainerContext value={current.child.document.body}>
          <div
            ref={surface}
            role="dialog"
            aria-label={gt`Fire and forget`}
            style={{ width: current.width, maxHeight: current.child.screen.availHeight }}
            className="flex flex-col overflow-y-auto bg-popover [-webkit-app-region:no-drag]"
          >
            {props.children(true)}
          </div>
        </PortalContainerContext>
      </OwnerWindowContext>,
      current.mount,
    );
  }
  return (
    <DialogWindow onWindowClosed={onClose}>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogPopup
          aria-label={gt`Fire and forget`}
          className="max-w-[38rem]"
          placement="top"
          showCloseButton={false}
          bottomStickOnMobile={false}
          initialFocus={() => {
            const field = textareaRef.current;
            if (field) field.setSelectionRange(field.value.length, field.value.length);
            return field;
          }}
          {...(props.opener
            ? {
                finalFocus: () => {
                  const opener = props.opener;
                  if (!opener?.isConnected) return false;
                  if (props.openerSelection) {
                    opener.focus({ preventScroll: true });
                    restoreSelection(opener, props.openerSelection);
                    return false;
                  }
                  return opener;
                },
              }
            : {})}
        >
          {props.children(false)}
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
