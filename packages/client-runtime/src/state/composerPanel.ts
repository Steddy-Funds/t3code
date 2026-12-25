import type {
  AssetResource,
  EnvironmentId,
  MailDetail,
  MailFileView,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  ThreadComposerPanel,
  ThreadComposerPanelPage,
} from "@t3tools/contracts";
import { storedComposerPanel } from "@t3tools/shared/composerPanel";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";

interface ComposerPanelThread {
  readonly thread: Pick<OrchestrationV2AppThread, "composerPanel">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
}

export const offeredComposerPanel = (
  projection: ComposerPanelThread | null | undefined,
): ThreadComposerPanel | null =>
  projection ? storedComposerPanel(projection.thread, projection.runs) : null;

export interface ComposerPanelProps {
  readonly environmentId: EnvironmentId;
  readonly panel: ThreadComposerPanelPage | NonNullable<MailDetail["panel"]>;
  readonly mail?: {
    readonly id: MailDetail["id"];
    readonly messages: ReadonlyArray<
      | { readonly by: "user"; readonly seq: number }
      | { readonly by: "agent"; readonly seq: number; readonly files: ReadonlyArray<MailFileView> }
    >;
  };
  readonly onFill: (text: string) => void;
}

export function resolveComposerPanelResource(
  panel: ComposerPanelProps["panel"],
  mail?: ComposerPanelProps["mail"],
): AssetResource | null {
  if ("seq" in panel) {
    if (!mail) return null;
    const message = mail.messages.find((entry) => entry.seq === panel.seq);
    if (message?.by !== "agent") return null;
    const file = message.files.find((entry) => entry.name === panel.page.file);
    if (file?.state !== "here" || !file.page) return null;
    return { _tag: "mail-file", mailId: mail.id, sha256: file.sha256 };
  }
  return {
    _tag: "attachment",
    attachmentId: panel.page.attachmentId,
    fileName: htmlRenderFileName(panel.title),
    mimeType: "text/html",
    disposition: "inline",
  };
}
