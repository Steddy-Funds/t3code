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
  readonly onRefused?: (() => void) | undefined;
  readonly refused?: boolean | undefined;
  readonly maxFillChars?: number | undefined;
}

export type ComposerPanelResolution =
  | { readonly status: "ready"; readonly resource: AssetResource }
  | { readonly status: "arriving" }
  | { readonly status: "missing" };

export function resolveComposerPanel(
  panel: ComposerPanelProps["panel"],
  mail?: ComposerPanelProps["mail"],
): ComposerPanelResolution {
  if ("seq" in panel) {
    if (!mail) return { status: "missing" };
    const message = mail.messages.find((entry) => entry.seq === panel.seq);
    if (message?.by !== "agent") return { status: "missing" };
    const file = message.files.find((entry) => entry.name === panel.page.file);
    if (!file?.page) return { status: "missing" };
    if (file.state === "arriving") return { status: "arriving" };
    if (file.state !== "here") return { status: "missing" };
    return {
      status: "ready",
      resource: {
        _tag: "mail-file",
        mailId: mail.id,
        sha256: file.sha256,
        renderIntent: "composer-panel",
      },
    };
  }
  return {
    status: "ready",
    resource: {
      _tag: "attachment",
      attachmentId: panel.page.attachmentId,
      fileName: htmlRenderFileName(panel.title),
      mimeType: "text/html",
      disposition: "inline",
      renderIntent: "composer-panel",
    },
  };
}

export function resolveComposerPanelResource(
  panel: ComposerPanelProps["panel"],
  mail?: ComposerPanelProps["mail"],
): AssetResource | null {
  const resolved = resolveComposerPanel(panel, mail);
  return resolved.status === "ready" ? resolved.resource : null;
}

export const mailPanelForReply = (
  mail: Pick<MailDetail, "panel" | "messages">,
  shown: ReadonlyArray<MailDetail["messages"][number]>,
): MailDetail["panel"] => {
  if (shown.length === mail.messages.length) return mail.panel;
  const last = shown.findLast((message) => message.by === "agent" && message.panel !== undefined);
  return last?.by === "agent" && last.panel ? { ...last.panel, seq: last.seq } : null;
};

export function withoutPanelFile(
  message: Extract<MailDetail["messages"][number], { by: "agent" }>,
) {
  const name = message.panel?.page.file;
  return name === undefined
    ? message
    : {
        ...message,
        files: message.files.filter((file) => !(file.name === name && file.page !== undefined)),
      };
}
