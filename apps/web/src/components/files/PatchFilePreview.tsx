import type { CodeViewDiffItem } from "@pierre/diffs";
import { useMessages } from "gt-react";
import { useState } from "react";

import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import {
  SIDE_BY_SIDE_MIN_WIDTH,
  SideBySideDiffPanel,
} from "~/components/diffs/sbs/SideBySideDiffPanel";
import { SideBySideDiffView } from "~/components/diffs/sbs/SideBySideDiffView";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import {
  buildFileDiffRenderKey,
  getRenderablePatch,
  resolveDiffThemeName,
  resolveFileDiffPath,
} from "~/lib/diffRendering";
import { observeResize } from "~/lib/observeResize";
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
  const diffSideBySide = useClientSettings((settings) => settings.diffSideBySide);
  const [narrow, setNarrow] = useState(false);
  const [selectedFileKey, setSelectedFileKey] = useState<string | null>(null);
  const observeArea = useStableCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    return observeResize(element, ([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < SIDE_BY_SIDE_MIN_WIDTH);
    });
  });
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
  const items: CodeViewDiffItem<undefined>[] = patch.files.map((fileDiff, index) => ({
    id: `${index}:${buildFileDiffRenderKey(fileDiff)}`,
    type: "diff",
    fileDiff,
  }));
  return (
    <div ref={observeArea} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {diffSideBySide && !narrow ? (
        <SideBySideDiffPanel
          files={items.map((item) => ({
            fileKey: item.id,
            filePath: resolveFileDiffPath(item.fileDiff),
            fileDiff: item.fileDiff,
          }))}
          selectedFileKey={selectedFileKey}
          onSelectFile={setSelectedFileKey}
          scopeKey={props.cacheKey}
          contentsKey={props.cacheKey}
          ignoreWhitespace={false}
          patchState={() => PATCH_FILE_STATE}
          onRequestPatch={ignorePatchRequest}
          onRetryPatch={ignorePatchRequest}
          // A patch file holds only its hunks, so the view's "changed lines only" notice says nothing new.
          renderView={(viewProps) => <SideBySideDiffView {...viewProps} notice={null} />}
        />
      ) : (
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
      )}
    </div>
  );
}

const PATCH_FILE_STATE = { pending: false, error: false, truncated: false };
const ignorePatchRequest = () => {};
