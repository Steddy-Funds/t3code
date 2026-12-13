import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useGT } from "gt-react";
import { use } from "react";

import { languageOfInfoString, withInfoStringLanguage } from "~/composer-code-languages";
import { TSP_HEADER_SPEC, type TspHeaderView } from "~/composer-tsp-intel";

import { useRenderedAppearance } from "../../hooks/useTheme";
import { MarkdownCodeBlockFrame } from "./MarkdownCodeBlock";
import { ComposerCodeBlockLanguagePicker } from "./ComposerCodeBlockLanguagePicker";
import { CodeProblemCount } from "../code/useCodeDiagnostics";
import { TabCompletionChip } from "../code/useEditPrediction";
import { ComposerContextActionsContext } from "../composerContextActions";

export function ComposerCodeBlockNodeView({
  node,
  editor,
  getPos,
  updateAttributes,
  decorations,
}: NodeViewProps) {
  const gt = useGT();
  const { environmentId } = use(ComposerContextActionsContext);
  const resolvedTheme = useRenderedAppearance();
  // The composer's TSP intelligence: a count and the server's chip, only while something is wrong.
  const header = decorations
    .map((decoration) => (decoration.spec as Record<string, unknown>)[TSP_HEADER_SPEC])
    .find((value): value is TspHeaderView => value !== undefined);
  const info = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const language = languageOfInfoString(info);

  const changeLanguage = (next: string) => {
    updateAttributes({ language: withInfoStringLanguage(info, next) });
    const position = getPos();
    if (typeof position === "number") {
      editor
        .chain()
        .focus(position + 1 + node.content.size)
        .run();
    }
  };

  return (
    <MarkdownCodeBlockFrame
      as={NodeViewWrapper}
      language={language || "text"}
      fenceTitle={null}
      theme={resolvedTheme}
      headerProps={{ contentEditable: false }}
      title={
        <ComposerCodeBlockLanguagePicker
          language={language}
          theme={resolvedTheme}
          disabled={!editor.isEditable}
          onChange={changeLanguage}
        />
      }
      actions={
        header === undefined ? null : (
          <span className="flex items-center gap-1">
            <CodeProblemCount
              count={{ errors: header.errors, warnings: header.warnings }}
              onNext={header.onNextProblem}
            />
            {header.serverFailed ? (
              <span className="flex items-center gap-1 rounded-full border border-destructive/40 px-1.5 text-2xs text-destructive">
                <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
                {gt("tsp stopped")}
              </span>
            ) : null}
            {header.tabCompletion && environmentId !== null ? (
              <TabCompletionChip environmentId={environmentId} {...header.tabCompletion} />
            ) : null}
          </span>
        )
      }
    >
      <div className="chat-markdown-shiki">
        <pre className="max-w-full overflow-x-auto px-3 pt-1 pb-2">
          <NodeViewContent<"code">
            as="code"
            className="block min-h-[1lh] font-mono whitespace-pre-wrap text-inherit [overflow-wrap:anywhere]"
          />
        </pre>
      </div>
    </MarkdownCodeBlockFrame>
  );
}
