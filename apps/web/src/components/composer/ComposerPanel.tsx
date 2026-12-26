import {
  resolveComposerPanel,
  type ComposerPanelProps,
} from "@t3tools/client-runtime/state/composer-panel";
import type { AssetResource } from "@t3tools/contracts";
import {
  applyComposerPanelFill,
  clampComposerPanelHeight,
  type ComposerPanelFillState,
} from "@t3tools/shared/composerPanel";
import { T, Var } from "gt-react";
import { useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";

export function useComposerPanelFill(
  resetKey: string | null,
  readDraft: () => string,
  writeDraft: (next: string) => boolean,
): {
  readonly onFill: (rawFill: string) => void;
  readonly onRefused: () => void;
  readonly refused: boolean;
} {
  const fillStateRef = useRef<{
    key: string | null;
    fill: ComposerPanelFillState | null;
  }>({ key: resetKey, fill: null });
  const [refusedKey, setRefusedKey] = useState<string | null>(null);

  return {
    onFill: (rawFill: string) => {
      const previous = fillStateRef.current.key === resetKey ? fillStateRef.current.fill : null;
      const { text, state } = applyComposerPanelFill(readDraft(), rawFill, previous);
      if (writeDraft(text)) {
        fillStateRef.current = { key: resetKey, fill: state };
        setRefusedKey(null);
      }
    },
    onRefused: () => {
      const previous = fillStateRef.current.key === resetKey ? fillStateRef.current.fill : null;
      if (previous !== null) {
        const current = readDraft();
        const { text } = applyComposerPanelFill(current, "", previous);
        if (text === current || writeDraft(text)) {
          fillStateRef.current = { key: resetKey, fill: null };
        }
      }
      setRefusedKey(resetKey);
    },
    refused: resetKey !== null && refusedKey === resetKey,
  };
}

function ComposerPanelFailure({ title }: { readonly title: string }) {
  return (
    <p data-composer-panel="error" className="truncate px-2 py-0.5 text-muted-foreground text-xs">
      <T>
        Unable to load <Var>{title}</Var>
      </T>
    </p>
  );
}

function ComposerPanelBody({
  environmentId,
  panel: { title, height },
  resource,
  onFill,
  onRefused,
  refused,
}: ComposerPanelProps & { readonly resource: AssetResource }) {
  const [src, setSrc] = useState<string | null>(null);
  const asset = useLongLivedAssetUrl(src === null ? environmentId : null, resource);
  if (src === null && asset._tag === "Success") setSrc(asset.url);
  const [failed, setFailed] = useState(false);
  if (failed || (src === null && asset._tag === "Failure")) {
    return <ComposerPanelFailure title={title} />;
  }
  return (
    <section
      aria-label={title}
      data-composer-panel="attached"
      className="relative z-0 mx-1.5 -mb-2.5 flex flex-col overflow-hidden rounded-t-2xl border border-b-0 border-border/80 bg-background pb-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 px-2 pt-2">
        <span className="min-w-0 truncate font-medium text-2xs text-muted-foreground">
          <T>
            <Var>{title}</Var> · agent panel
          </T>
        </span>
        <span className="shrink-0 whitespace-nowrap text-3xs text-muted-foreground/75">
          <T>fills reply</T>
        </span>
      </div>
      {refused ? (
        <p
          role="status"
          data-composer-panel="refused"
          className="px-2 pt-1 text-2xs text-muted-foreground"
        >
          <T>That pick couldn't be added to the reply.</T>
        </p>
      ) : null}
      <div
        className="max-h-[min(24rem,35dvh)] w-full overflow-hidden"
        style={{ height: clampComposerPanelHeight(height) }}
      >
        {src !== null ? (
          <HtmlRenderDocument
            src={src}
            title={title}
            className="block size-full"
            containScroll
            onComposerFill={onFill}
            onComposerFillRefused={onRefused}
            onLoadError={() => setFailed(true)}
          />
        ) : null}
      </div>
    </section>
  );
}

export function ComposerPanel(props: ComposerPanelProps) {
  const resolved = resolveComposerPanel(props.panel, props.mail);
  if (resolved.status === "arriving") return null;
  if (resolved.status === "missing") return <ComposerPanelFailure title={props.panel.title} />;
  return (
    <ComposerPanelBody
      key={`${props.environmentId}:${JSON.stringify(resolved.resource)}`}
      {...props}
      resource={resolved.resource}
    />
  );
}
