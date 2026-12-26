import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { FileSurfaceAction } from "./fileSurfaceChrome";

async function download(url: string, failure: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(failure);
  return response.blob();
}

const REVOKE_AFTER_DOWNLOAD_STARTED_MS = 30_000;

export function SaveFileAction(props: {
  readonly name: string;
  readonly readFile: () => Promise<string | Blob | null>;
}) {
  const m = useMessages();
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    const file = await props.readFile();
    if (!file) throw new Error(gt`Reconnect to the environment and try again.`);
    const failure = gt`The file could not be loaded. Try again.`;
    const blob = typeof file === "string" ? await download(file, failure) : file;
    // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
    const blobUrl = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(blobUrl), REVOKE_AFTER_DOWNLOAD_STARTED_MS);
    const anchor = document.createElement("a");
    anchor.href = blobUrl;
    anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
    anchor.click();
  };
  return (
    <FileSurfaceAction
      label={saving ? gt`Preparing file…` : gt`Save file`}
      disabled={saving}
      onPress={() => {
        setSaving(true);
        void save()
          .catch((cause: unknown) =>
            toastManager.add({
              type: "error",
              title: gt`Could not save file`,
              description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
            }),
          )
          .finally(() => setSaving(false));
      }}
    >
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}
