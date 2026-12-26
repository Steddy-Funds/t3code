import type {
  AssetResource,
  EnvironmentId,
  MailDetail,
  MailFileView,
  MailId,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  ThreadComposerPanel,
  ThreadComposerPanelPage,
  ThreadId,
} from "@t3tools/contracts";
import {
  applyComposerPanelFill,
  type ComposerPanelFillState,
  storedComposerPanel,
} from "@t3tools/shared/composerPanel";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { Atom, type AtomRegistry } from "effect/reactivity";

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

export interface ComposerPanelOwner {
  readonly environmentId: EnvironmentId;
  readonly id: MailId | ThreadId;
}

export interface ComposerPanelKey {
  readonly owner: ComposerPanelOwner;
  readonly panel: string;
}

export interface ComposerPanelDraft {
  readonly read: () => string;
  readonly write: (next: string) => boolean;
}

interface RememberedComposerPanelFill {
  readonly panel: string;
  readonly fill: ComposerPanelFillState;
}

export const REMEMBERED_COMPOSER_PANEL_FILLS = 50;

const rememberedFills = Atom.make<ReadonlyMap<string, RememberedComposerPanelFill>>(new Map()).pipe(
  Atom.keepAlive,
);

const environmentPrefix = (environmentId: EnvironmentId) => `${JSON.stringify(environmentId)}:`;

const ownerKey = ({ environmentId, id }: ComposerPanelOwner) =>
  environmentPrefix(environmentId) + id;

const rememberedFillFamily = Atom.family((owner: string) =>
  Atom.make((get) => get(rememberedFills).get(owner) ?? null),
);

const noRememberedFill = Atom.make<RememberedComposerPanelFill | null>(null);

export const rememberedComposerPanelFillAtom = (key: ComposerPanelKey | null) =>
  key === null ? noRememberedFill : rememberedFillFamily(ownerKey(key.owner));

export const composerPanelFillFor = (
  remembered: RememberedComposerPanelFill | null,
  key: ComposerPanelKey | null,
): ComposerPanelFillState | null =>
  remembered !== null && remembered.panel === key?.panel ? remembered.fill : null;

const readFill = (registry: AtomRegistry.AtomRegistry, key: ComposerPanelKey) =>
  composerPanelFillFor(registry.get(rememberedComposerPanelFillAtom(key)), key);

function rememberFill(
  registry: AtomRegistry.AtomRegistry,
  key: ComposerPanelKey,
  fill: ComposerPanelFillState | null,
) {
  const owner = ownerKey(key.owner);
  const others = [...registry.get(rememberedFills)].filter(([each]) => each !== owner);
  registry.set(
    rememberedFills,
    new Map(
      fill === null
        ? others
        : [
            ...others.slice(-(REMEMBERED_COMPOSER_PANEL_FILLS - 1)),
            [owner, { panel: key.panel, fill }],
          ],
    ),
  );
}

export function pickComposerPanelFill(
  registry: AtomRegistry.AtomRegistry,
  key: ComposerPanelKey,
  rawFill: string,
  draft: ComposerPanelDraft,
): boolean {
  const { text, state } = applyComposerPanelFill(draft.read(), rawFill, readFill(registry, key));
  if (!draft.write(text)) return false;
  rememberFill(registry, key, state);
  return true;
}

export function takeBackComposerPanelFill(
  registry: AtomRegistry.AtomRegistry,
  key: ComposerPanelKey,
  draft: ComposerPanelDraft,
): void {
  const previous = readFill(registry, key);
  if (previous === null) return;
  const current = draft.read();
  const { text } = applyComposerPanelFill(current, "", previous);
  if (text !== current) draft.write(text);
}

function forgetFills(registry: AtomRegistry.AtomRegistry, isGone: (owner: string) => boolean) {
  const fills = registry.get(rememberedFills);
  const kept = new Map([...fills].filter(([owner]) => !isGone(owner)));
  if (kept.size !== fills.size) registry.set(rememberedFills, kept);
}

export const forgetComposerPanelFill = (
  registry: AtomRegistry.AtomRegistry,
  owner: ComposerPanelOwner,
) => forgetFills(registry, (each) => each === ownerKey(owner));

export const clearComposerPanelFillsEnvironment = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) => forgetFills(registry, (each) => each.startsWith(environmentPrefix(environmentId)));
