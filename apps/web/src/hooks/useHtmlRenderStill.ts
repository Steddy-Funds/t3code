import {
  type HtmlRenderStill,
  htmlRenderStillFor,
  htmlRenderStillUrl,
  readHtmlRenderStill,
} from "@t3tools/shared/htmlRender";
import { useEffect, useEffectEvent, useState } from "react";

import { useHtmlRenderTheme } from "./useHtmlRenderTheme";
import { useObjectUrl } from "./useObjectUrl";

const MAX_KEPT_STILLS = 200;
const MAX_ASKS = 40;
const LONGEST_PAUSE_MS = 30_000;
const kept = new Map<string, HtmlRenderStill>();

export interface HtmlRenderStillFrame {
  readonly src: string;
  readonly height: number;
  readonly appearance: "dark" | "light";
}

function pause(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

async function fetchStill(url: string, signal: AbortSignal) {
  for (let ask = 0; ask < MAX_ASKS; ask++) {
    const response = await fetch(url, { signal }).catch(() => undefined);
    signal.throwIfAborted();
    if (response?.status === 200) return response;
    await response?.body?.cancel();
    if (response !== undefined && response.status !== 202) return undefined;
    await pause(Math.min(LONGEST_PAUSE_MS, 1_000 * 2 ** ask), signal);
  }
  return undefined;
}

async function askForStill(src: string, signal: AbortSignal) {
  const response = await fetchStill(htmlRenderStillUrl(src, undefined), signal);
  if (!response?.headers.get("content-type")?.includes("application/json")) {
    await response?.body?.cancel();
    return undefined;
  }
  return readHtmlRenderStill(await response.json());
}

export function useHtmlRenderStill(
  key: string,
  src: string | null,
  width: number,
  renewSrc?: () => Promise<string | null>,
): HtmlRenderStillFrame | null {
  const theme = useHtmlRenderTheme();
  const [still, setStill] = useState(() => kept.get(key));
  const drawable = src !== null && !src.startsWith("blob:");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches what the server drew of the page while mounted
  useEffect(() => {
    if (still !== undefined || !drawable || src === null) return;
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
  }, [drawable, key, src, still]);

  const fit = still && htmlRenderStillFor(still, theme.appearance, width);
  const copy = fit?.copy;
  const wanted = copy === undefined ? null : `${copy} ${JSON.stringify(theme)}`;
  const [page, setPage] = useState<{ readonly shows: string; readonly blob: Blob } | null>(null);
  const copyUrl =
    copy === undefined || src === null || page?.shows === wanted
      ? null
      : htmlRenderStillUrl(src, { index: copy, theme });
  const renewCopyUrl = useEffectEvent(async () => {
    const renewed = await renewSrc?.();
    return renewed && copy !== undefined
      ? htmlRenderStillUrl(renewed, { index: copy, theme })
      : undefined;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the drawn copy itself, so showing it again later needs no address that may have expired
  useEffect(() => {
    if (copyUrl === null || wanted === null) return;
    const request = new AbortController();
    const fetchCopy = async () => {
      const response = await fetchStill(copyUrl, request.signal);
      if (response !== undefined) return response.blob();
      const renewed = await renewCopyUrl();
      return renewed && (await fetchStill(renewed, request.signal))?.blob();
    };
    fetchCopy().then(
      (blob) => {
        if (blob && !request.signal.aborted) setPage({ shows: wanted, blob });
      },
      () => undefined,
    );
    return () => request.abort();
  }, [copyUrl, wanted]);
  const url = useObjectUrl(page?.blob ?? null);

  return fit && url !== null
    ? { src: url, height: fit.height, appearance: theme.appearance }
    : null;
}
