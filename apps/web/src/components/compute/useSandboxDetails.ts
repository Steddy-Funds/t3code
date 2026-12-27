import { useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeIntersection } from "~/lib/observeIntersection";

function showSandbox(section: HTMLElement) {
  section.focus({ preventScroll: true });
  section.scrollIntoView({ block: "start", inline: "nearest" });
}

export function useSandboxDetails(
  threadKey: string | null,
  panelOpen: boolean,
  openPanel: () => void,
) {
  const section = useRef<HTMLElement | null>(null);
  const [requested, setRequested] = useState<string | null>(null);
  const [inView, setInView] = useState(false);
  const reveal = requested !== null && requested === threadKey && panelOpen;
  if (requested !== null && !reveal) setRequested(null);

  const open = useStableCallback(() => {
    openPanel();
    setRequested(threadKey);
    if (section.current) showSandbox(section.current);
  });
  const attach = useStableCallback((element: HTMLElement | null) => {
    if (element === null) return;
    section.current = element;
    const frame = reveal ? requestAnimationFrame(() => showSandbox(element)) : null;
    const stop = observeIntersection(
      element,
      (entry) => setInView(entry.isIntersecting && entry.intersectionRatio >= 0.01),
      {
        threshold: 0.01,
      },
    );
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      stop();
      section.current = null;
      setInView(false);
    };
  });
  return { open, attach, reveal, visible: panelOpen && inView };
}
