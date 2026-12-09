import type { CodeViewItem } from "@pierre/diffs";
import { useMessages } from "gt-react";

import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import {
  buildFileDiffRenderKey,
  getRenderablePatch,
  resolveDiffThemeName,
} from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

import SourceFilePreview from "./ReadOnlySourcePreview";

export function PatchFilePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly cacheKey: string;
  readonly wordWrap: boolean;
}) {
  const m = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffLayout = useClientSettings((settings) => settings.diffLayout);
  const patch = getRenderablePatch(props.text, `file-preview:${props.cacheKey}`, {}, m);
  if (patch === null || patch.kind === "raw") {
    return (
      <>
        {patch?.kind === "raw" ? (
          <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
            {patch.reason}
          </div>
        ) : null}
        <SourceFilePreview name={props.name} text={props.text} wordWrap={props.wordWrap} />
      </>
    );
  }
  const items: CodeViewItem<undefined>[] = patch.files.map((fileDiff, index) => ({
    id: `${index}:${buildFileDiffRenderKey(fileDiff)}`,
    type: "diff",
    fileDiff,
  }));
  return (
    <StyledDiffCodeView
      key={resolvedTheme}
      className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
      items={items}
      options={{
        diffStyle: diffLayout === "split" ? "split" : "unified",
        lineDiffType: "none",
        overflow: props.wordWrap ? "wrap" : "scroll",
        theme: resolveDiffThemeName(resolvedTheme),
        themeType: resolvedTheme,
        preferredHighlighter: PREFERRED_HIGHLIGHTER,
        stickyHeaders: true,
      }}
    />
  );
}
