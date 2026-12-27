import { useAtomValue } from "@effect/atom-react";
import {
  type ComposerPanelDraft,
  composerPanelFillFor,
  composerPanelStateFor,
  type ComposerPanelKey,
  type ComposerPanelProps,
  type ReplacedComposerPanelFill,
  holdsWords,
  pickComposerPanelFill,
  putBackComposerPanelFill,
  rememberedComposerPanelFillAtom,
  resolveComposerPanel,
  takeBackComposerPanelFill,
} from "@t3tools/client-runtime/state/composer-panel";
import type { AssetResource } from "@t3tools/contracts";
import {
  clampComposerPanelHeight,
  remainingComposerPanelFillChars,
} from "@t3tools/shared/composerPanel";
import {
  type ComposerPanelOpeningClick,
  HTML_RENDER_COLUMN_WIDTH,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useBoxWidth } from "~/hooks/useBoxWidth";
import { useFramedPage } from "~/hooks/useFramedPage";
import { useHtmlRenderStill } from "~/hooks/useHtmlRenderStill";
import { usePageAddress } from "~/hooks/usePageAddress";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { FramedPage } from "../files/FramedPage";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function useComposerPanelFill(
  key: ComposerPanelKey | null,
  draft: ComposerPanelDraft,
  limit?: { readonly draft: string; readonly maxChars: number },
): {
  readonly onFill: ComposerPanelProps["onFill"];
  readonly onRefused: () => void;
  readonly refused: boolean;
  readonly maxFillChars: number | undefined;
  readonly state: string | undefined;
  readonly replaced: ReplacedComposerPanelFill | null;
} {
  const remembered = useAtomValue(rememberedComposerPanelFillAtom(key));
  const lastPick = composerPanelFillFor(remembered, key);
  const shownPanel = key === null ? null : JSON.stringify(key);
  const [refusedPanel, setRefusedPanel] = useState<string | null>(null);
  const [replaced, setReplaced] = useState<{ panel: string | null; text: string } | null>(null);

  return {
    onFill: (rawFill, pick) => {
      if (key === null) return false;
      const result = pickComposerPanelFill(appAtomRegistry, key, rawFill, draft, pick);
      setRefusedPanel(result.picked ? null : shownPanel);
      if (result.replaced !== null) setReplaced({ panel: shownPanel, text: result.replaced });
      else if (result.picked && replaced !== null && holdsWords(rawFill, replaced.text)) {
        setReplaced(null);
      }
      return result.picked;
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
    state: composerPanelStateFor(remembered, key),
    replaced:
      key === null || lastPick === null || replaced?.panel !== shownPanel
        ? null
        : {
            text: replaced.text,
            undo: () => {
              const isBack = putBackComposerPanelFill(appAtomRegistry, key, replaced.text, draft);
              setRefusedPanel(isBack ? null : shownPanel);
              if (isBack) setReplaced(null);
            },
          },
  };
}

function ComposerPanelFailure({
  title,
  onRetry,
}: {
  readonly title: string;
  readonly onRetry?: () => void;
}) {
  return (
    <div
      data-composer-panel="error"
      className="flex min-w-0 items-center gap-1 px-2 py-0.5 text-muted-foreground text-xs"
    >
      <span className="min-w-0 truncate">
        <T>
          Unable to load <Var>{title}</Var>
        </T>
      </span>
      {onRetry === undefined ? null : (
        <Button size="micro" variant="ghost" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      )}
    </div>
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
  state,
  replaced,
}: ComposerPanelProps & { readonly resource: AssetResource }) {
  const {
    src,
    failed: hasNoAddress,
    renewSrc,
    prepare,
    renew,
  } = usePageAddress(environmentId, resource);
  const gt = useGT();
  const [failed, setFailed] = useState(false);
  const page = useFramedPage();
  const { width, boxRef } = useBoxWidth(HTML_RENDER_COLUMN_WIDTH);
  const still = useHtmlRenderStill(JSON.stringify(resource), src, width, renewSrc);
  const [openingClick, setOpeningClick] = useState<ComposerPanelOpeningClick>();
  if (failed || hasNoAddress) {
    const retry = async () => {
      if (await renew()) setFailed(false);
    };
    return <ComposerPanelFailure title={title} onRetry={() => void retry()} />;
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
      {replaced ? (
        <div
          role="status"
          data-composer-panel="replaced"
          className="flex min-w-0 items-center gap-1 px-2 pt-1 text-2xs text-muted-foreground"
        >
          <SharedTooltipTrigger
            onlyWhenTruncated
            label={replaced.text}
            render={
              <span className="min-w-0 truncate">
                <T>
                  Replaced: <Var>{replaced.text}</Var>
                </T>
              </span>
            }
          />
          <Button size="micro" variant="ghost" onClick={replaced.undo}>
            {gt`Undo`}
          </Button>
        </div>
      ) : null}
      <div
        ref={boxRef}
        className="max-h-[min(24rem,35dvh)] w-full overflow-hidden"
        style={{ height: clampComposerPanelHeight(height) }}
      >
        {src !== null ? (
          <FramedPage
            page={page}
            title={title}
            still={still}
            className="size-full"
            prepare={prepare}
            onOpening={setOpeningClick}
          >
            <HtmlRenderDocument
              frameRef={page.frameRef}
              src={src}
              title={title}
              className="block size-full"
              containScroll
              openingClick={openingClick}
              composerPanelState={state}
              onComposerFill={onFill}
              onComposerFillRefused={onRefused}
              maxComposerFillChars={maxFillChars}
              onLoadError={() => setFailed(true)}
            />
          </FramedPage>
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
