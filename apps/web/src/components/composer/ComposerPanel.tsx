import { useAtomValue } from "@effect/atom-react";
import {
  type ComposerPanelDraft,
  composerPanelFillFor,
  type ComposerPanelKey,
  type ComposerPanelProps,
  pickComposerPanelFill,
  rememberedComposerPanelFillAtom,
  resolveComposerPanel,
  takeBackComposerPanelFill,
} from "@t3tools/client-runtime/state/composer-panel";
import type { AssetResource } from "@t3tools/contracts";
import {
  clampComposerPanelHeight,
  remainingComposerPanelFillChars,
} from "@t3tools/shared/composerPanel";
import { T, Var } from "gt-react";
import { useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";

export function useComposerPanelFill(
  key: ComposerPanelKey | null,
  draft: ComposerPanelDraft,
  limit?: { readonly draft: string; readonly maxChars: number },
): {
  readonly onFill: (rawFill: string) => void;
  readonly onRefused: () => void;
  readonly refused: boolean;
  readonly maxFillChars: number | undefined;
} {
  const lastPick = composerPanelFillFor(useAtomValue(rememberedComposerPanelFillAtom(key)), key);
  const shownPanel = key === null ? null : JSON.stringify(key);
  const [refusedPanel, setRefusedPanel] = useState<string | null>(null);

  return {
    onFill: (rawFill: string) => {
      if (key === null) return;
      const picked = pickComposerPanelFill(appAtomRegistry, key, rawFill, draft);
      setRefusedPanel(picked ? null : shownPanel);
    },
    onRefused: () => {
      if (key === null) return;
      takeBackComposerPanelFill(appAtomRegistry, key, draft);
      setRefusedPanel(shownPanel);
    },
    refused: shownPanel !== null && refusedPanel === shownPanel,
    maxFillChars:
      limit === undefined
        ? undefined
        : remainingComposerPanelFillChars(limit.draft, lastPick, limit.maxChars),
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
  maxFillChars,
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
            maxComposerFillChars={maxFillChars}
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
