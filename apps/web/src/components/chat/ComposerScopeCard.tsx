import type { ScopeChip } from "@t3tools/client-runtime/state/tsp-scope-comments";
import type { CodeScopeAnchor, CodeScopePlacement, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { codeIntelEnvironment } from "~/state/codeIntel";
import { useEnvironmentQuery } from "~/state/query";

import type { CodePopupAnchor } from "../code/CodeNavigationPopup";

const NAMES_SHOWN = 6;

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** The chip's words: file and line, a new file's path, or that nothing was found. */
export function scopeChipLabel(
  chip: ScopeChip,
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly note?: string } {
  const { state } = chip;
  if (state._tag === "resolving") return { label: "" };
  if (state._tag === "unresolved") return { label: gt("no place found") };
  const { anchor } = state;
  const label = anchor.exists
    ? anchor.line === undefined
      ? fileName(anchor.path)
      : gt("{file}:{line} · end of file", { file: fileName(anchor.path), line: anchor.line })
    : gt("new · {path}", { path: anchor.path });
  return state.candidates.length > 1
    ? { label, note: gt("1 of {count}", { count: state.candidates.length }) }
    : { label };
}

/**
 * A scope chip's card: the place's last lines and the names it gives, or for a new file what sits
 * beside it. The way back from a pick, and the other places the server weighed, are on it.
 */
export function ComposerScopeCard(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly chip: ScopeChip;
  readonly anchor: CodePopupAnchor;
  readonly onPick: (anchor: CodeScopeAnchor) => void;
  readonly onFindAgain: () => void;
  readonly onOpenFile: (path: string) => void;
  readonly onClose: () => void;
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
}) {
  const gt = useGT();
  const { chip } = props;
  const { state } = chip;
  const anchor = state._tag === "resolved" ? state.anchor : null;
  const peek = useEnvironmentQuery(
    anchor === null
      ? null
      : codeIntelEnvironment.scopePeek({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, path: anchor.path },
        }),
  );
  const governed = Math.max(0, chip.governs.end - chip.governs.start + 1 - chip.comment.lineCount);
  const candidates: ReadonlyArray<CodeScopePlacement> =
    state._tag === "resolving"
      ? []
      : state.candidates.filter((candidate) => candidate.path !== anchor?.path);
  const names = peek.data?.names ?? [];

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <PopoverPopup
        data-tsp-scope-card=""
        anchor={props.anchor}
        side="top"
        align="start"
        padding="none"
        initialFocus={false}
        finalFocus={false}
        onPointerEnter={props.onPointerEnter}
        onPointerLeave={props.onPointerLeave}
      >
        <div className="flex w-[min(34rem,90vw)] flex-col gap-2 p-2.5 text-xs">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 rounded border px-1 font-mono text-2xs text-muted-foreground uppercase">
              {anchor === null
                ? gt("No place")
                : anchor.exists
                  ? gt("File", { $context: "a source file, as a label" })
                  : gt("New file")}
            </span>
            {anchor === null ? (
              <span className="font-mono font-semibold">{gt("checked on its own")}</span>
            ) : (
              <>
                <span className="shrink-0 font-mono font-semibold">{fileName(anchor.path)}</span>
                <span className="min-w-0 truncate text-muted-foreground [direction:rtl]">
                  {anchor.exists ? anchor.path : `${folderOf(anchor.path)}/`}
                </span>
              </>
            )}
          </div>

          {anchor === null ? (
            <p className="text-muted-foreground">
              {gt(
                "Nothing in this project matches “{words}”. The code under it sees the names in this prompt only.",
                { words: chip.comment.words },
              )}
            </p>
          ) : !anchor.exists ? (
            <>
              <p className="text-muted-foreground">
                {gt("No file yet. The section is checked as a new file in this folder.")}
              </p>
              {peek.data !== null && peek.data.beside.length > 0 ? (
                <NameRow label={gt("beside")} names={peek.data.beside} />
              ) : null}
            </>
          ) : peek.data !== null ? (
            <button
              type="button"
              className="rounded border bg-background text-start font-mono text-2xs hover:bg-accent/40"
              onClick={() => props.onOpenFile(anchor.path)}
            >
              {peek.data.text
                .map((line, index) => ({ line, number: peek.data!.startLine + index + 1 }))
                .map(({ line, number }) => (
                  <div key={number} className="flex gap-3 px-2 leading-5 whitespace-pre">
                    <span className="w-6 shrink-0 text-end text-muted-foreground/70 tabular-nums">
                      {number}
                    </span>
                    <span className="min-w-0 truncate">{line}</span>
                  </div>
                ))}
              <div className="border-s-2 border-foreground bg-muted/60 px-2 leading-5 text-muted-foreground">
                {gt(
                  "{count, plural, one {this section, {count} line} other {this section, {count} lines}}",
                  {
                    count: governed,
                  },
                )}
              </div>
            </button>
          ) : null}

          {names.length > 0 ? (
            <NameRow
              label={gt("in scope")}
              names={names.map((name) =>
                name.type === undefined ? name.name : `${name.name}: ${name.type}`,
              )}
            />
          ) : null}

          {state._tag === "resolved" && state.by === "user" ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{gt("You picked this place.")}</span>
              <Button type="button" size="xs" variant="outline" onClick={props.onFindAgain}>
                {gt("Find one again")}
              </Button>
            </div>
          ) : null}

          {candidates.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-muted-foreground">{gt("Other places it considered")}</span>
              <div className="flex flex-wrap gap-1">
                {candidates.map((candidate) =>
                  candidate.path === undefined ? null : (
                    <Button
                      key={candidate.path}
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        props.onPick({
                          path: candidate.path!,
                          namespace: candidate.namespace,
                          exists: true,
                        })
                      }
                    >
                      <span className="font-mono">{fileName(candidate.path)}</span>
                    </Button>
                  ),
                )}
              </div>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function NameRow(props: { readonly label: string; readonly names: ReadonlyArray<string> }) {
  const shown = props.names.slice(0, NAMES_SHOWN);
  const more = props.names.length - shown.length;
  return (
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-muted-foreground">{props.label}</span>
      {shown.map((name) => (
        <span key={name} className="max-w-56 truncate rounded border px-1 font-mono text-2xs">
          {name}
        </span>
      ))}
      {more > 0 ? <span className="text-muted-foreground tabular-nums">+{more}</span> : null}
    </div>
  );
}
