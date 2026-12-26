import { useEffect, useState } from "react";

import { drawFileStill } from "~/lib/fileStill";

import { useObjectUrl } from "./useObjectUrl";

export function useFileStill(key: string, src: string): string | null {
  const [drawn, setDrawn] = useState<{ readonly key: string; readonly page: Blob | null }>();
  const isDrawn = drawn?.key === key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the file each time it changes
  useEffect(() => {
    if (isDrawn) return;
    const request = new AbortController();
    drawFileStill(src, request.signal)
      .catch(() => null)
      .then((page) => {
        if (!request.signal.aborted) setDrawn({ key, page });
      });
    return () => request.abort();
  }, [isDrawn, key, src]);
  return useObjectUrl(drawn?.page ?? null);
}
