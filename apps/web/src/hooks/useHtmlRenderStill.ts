import {
  type HtmlRenderStill,
  htmlRenderStillFor,
  htmlRenderStillUrl,
  readHtmlRenderStill,
} from "@t3tools/shared/htmlRender";
import { useEffect, useState } from "react";

import { useHtmlRenderTheme } from "./useHtmlRenderTheme";

const MAX_KEPT_STILLS = 200;
const MAX_ASKS = 24;
const LONGEST_PAUSE_MS = 8_000;
const kept = new Map<string, HtmlRenderStill>();

export interface HtmlRenderStillFrame {
  readonly src: string;
  readonly height: number;
  readonly appearance: "dark" | "light";
}

async function askForStill(src: string, signal: AbortSignal) {
  for (let ask = 0; ask < MAX_ASKS; ask++) {
    const response = await fetch(htmlRenderStillUrl(src, undefined), { signal });
    if (response.status === 202) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(LONGEST_PAUSE_MS, 1_000 * 2 ** ask)),
      );
      continue;
    }
    const drawn =
      response.status === 200 && response.headers.get("content-type")?.includes("application/json");
    if (!drawn) {
      await response.body?.cancel();
      return undefined;
    }
    return readHtmlRenderStill(await response.json());
  }
  return undefined;
}

export function useHtmlRenderStill(
  key: string,
  src: string | null,
  width: number,
): HtmlRenderStillFrame | null {
  const theme = useHtmlRenderTheme();
  const [still, setStill] = useState(() => kept.get(key));
  const wanted = still === undefined && src !== null && !src.startsWith("blob:");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the page's drawn copies from the server while mounted
  useEffect(() => {
    if (!wanted || src === null) return;
    const request = new AbortController();
    askForStill(src, request.signal).then(
      (found) => {
        if (found === undefined || request.signal.aborted) return;
        kept.set(key, found);
        const [oldest] = kept.keys();
        if (kept.size > MAX_KEPT_STILLS && oldest !== undefined) kept.delete(oldest);
        setStill(found);
      },
      () => undefined,
    );
    return () => request.abort();
  }, [key, src, wanted]);

  const fit = still && htmlRenderStillFor(still, theme.appearance, width);
  const shown = fit ? `${fit.copy} ${JSON.stringify(theme)}` : null;
  const [frame, setFrame] = useState<{ shown: string; src: string } | null>(null);
  if (fit && shown !== null && src !== null && frame?.shown !== shown) {
    setFrame({ shown, src: htmlRenderStillUrl(src, { index: fit.copy, theme }) });
  }
  return fit && frame ? { src: frame.src, height: fit.height, appearance: theme.appearance } : null;
}
