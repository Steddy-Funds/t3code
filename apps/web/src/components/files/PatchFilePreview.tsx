import type { CodeViewDiffItem } from "@pierre/diffs";
import { useGT, useMessages } from "gt-react";
import { lazy, type ReactNode, Suspense, useState } from "react";

import { diffFileTreeEntries } from "~/components/diffs/diffFileTree.logic";
import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import { useCodeViewFileReveal } from "~/components/diffs/useCodeViewFileReveal";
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
  resolveFileDiffPath,
  useDiffThemeName,
} from "~/lib/diffRendering";
import { observeResize } from "~/lib/observeResize";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";

import { FileExplorerPane } from "./FileExplorerPane";
import SourceFilePreview from "./ReadOnlySourcePreview";

// Most patches hold one file and never show the tree, so they skip its code.
const DiffFileTree = lazy(() =>
  import("~/components/diffs/DiffFileTree").then((module) => ({ default: module.DiffFileTree })),
);

export function PatchFilePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly cacheKey: string;
  readonly wordWrap: boolean;
  /** Takes the file tree's place, above the patch. */
  readonly renderFiles?: (
    select: (path: string) => void,
    selectedPath: string | null,
  ) => ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const reveal = useCodeViewFileReveal();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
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
        {props.renderFiles?.(ignorePath, null)}
        <SourceFilePreview name={props.name} text={props.text} wordWrap={props.wordWrap} />
      </>
    );
  }
  const items: CodeViewDiffItem<undefined>[] = patch.files.map((fileDiff, index) => ({
    id: `${index}:${buildFileDiffRenderKey(fileDiff)}`,
    type: "diff",
    fileDiff,
  }));
  const files = items.map((item) => ({
    fileKey: item.id,
    filePath: resolveFileDiffPath(item.fileDiff),
    fileDiff: item.fileDiff,
  }));
  const sideBySide = diffSideBySide && !narrow;
  // Side by side always shows one file, the first until another is picked.
  const shownFile =
    files.find((file) => file.fileKey === selectedFileKey) ?? (sideBySide ? files[0] : undefined);
  const selectPath = (path: string) => {
    const file = files.find((candidate) => candidate.filePath === path);
    if (!file) return;
    setSelectedFileKey(file.fileKey);
    if (!sideBySide) reveal.request(file.fileKey);
  };
  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 overflow-hidden",
        props.renderFiles !== undefined && "flex-col",
      )}
    >
      {props.renderFiles ? (
        props.renderFiles(selectPath, shownFile?.filePath ?? null)
      ) : files.length > 1 ? (
        <FileExplorerPane
          side="left"
          resizable
          storageKey="t3code:patch-file-tree-width"
          defaultWidthFraction={0.3}
          resizeLabel={gt`Resize patch files`}
        >
          <Suspense>
            <DiffFileTree
              ariaLabel={gt`Files in this patch`}
              entries={diffFileTreeEntries(patch.files)}
              selectedPath={shownFile?.filePath ?? null}
              onSelectFile={selectPath}
            />
          </Suspense>
        </FileExplorerPane>
      ) : null}
      <div ref={observeArea} className="flex min-h-0 min-w-0 flex-1 flex-col">
        {sideBySide ? (
          <SideBySideDiffPanel
            files={files}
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
            viewerRef={reveal.attach}
            className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
            items={items}
            options={{
              diffStyle: diffLayout === "split" ? "split" : "unified",
              lineDiffType: "none",
              overflow: props.wordWrap ? "wrap" : "scroll",
              theme: diffThemeName,
              themeType: resolvedTheme,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              stickyHeaders: true,
              onPostRender: reveal.flush,
            }}
          />
        )}
      </div>
    </div>
  );
}

const PATCH_FILE_STATE = { pending: false, error: false, truncated: false };
const ignorePatchRequest = () => {};
const ignorePath = (_path: string) => {};
