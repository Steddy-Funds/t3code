import type { EnvironmentId, MailFileView, MailId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";

export type MailTextFileState =
  | { readonly state: "loading" }
  | { readonly state: "away"; readonly fileState: Exclude<MailFileView["state"], "here"> }
  | { readonly state: "error" }
  | { readonly state: "ready"; readonly text: string };

export function useMailTextFile(
  environmentId: EnvironmentId,
  mailId: MailId,
  file: MailFileView | undefined,
): MailTextFileState {
  const resource =
    file !== undefined && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const asset = useAssetUrlState(environmentId, resource);
  const url = asset._tag === "Success" ? asset.url : null;
  const [loaded, setLoaded] = useState<{
    readonly url: string;
    readonly text: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the file's text from its signed asset URL
  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal, credentials: "same-origin" })
      .then((response) => (response.ok ? response.text() : null))
      .then(
        (text) => {
          if (!controller.signal.aborted) setLoaded({ url, text });
        },
        () => {
          if (!controller.signal.aborted) setLoaded({ url, text: null });
        },
      );
    return () => controller.abort();
  }, [url]);

  if (file === undefined) return { state: "error" };
  if (file.state !== "here") return { state: "away", fileState: file.state };
  if (asset._tag === "Failure") return { state: "error" };
  if (url === null || loaded === null || loaded.url !== url) return { state: "loading" };
  return loaded.text === null ? { state: "error" } : { state: "ready", text: loaded.text };
}
