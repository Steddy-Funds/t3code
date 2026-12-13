import {
  countProblems,
  nextProblem,
  type ProblemCount,
} from "@t3tools/client-runtime/state/code-intel-editing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { CodeDiagnostic, EnvironmentId } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { registerCommands } from "~/shortcuts/dispatcher";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { codeIntelEnvironment } from "~/state/codeIntel";

import type { CodeBuffer } from "./useCodeBuffer";
import type { CodeView } from "./useCodeEditing";
import type { CodeIntelFile } from "./useCodeIntelFile";

const EDIT_DEBOUNCE_MS = 300;
const NO_PROBLEMS: ReadonlyArray<CodeDiagnostic> = [];

/**
 * The server's problems for the text on screen, as squiggles with their message on hover. Old
 * marks move with the text until the next answer replaces them all; a server that stops takes
 * them with it. F2 and the header's count go to the next one.
 */
export function useCodeDiagnostics(options: {
  readonly environmentId: EnvironmentId;
  readonly path: string | null;
  readonly active: boolean;
  readonly text: string;
  readonly intel: CodeIntelFile;
  readonly buffer: CodeBuffer;
  readonly view: CodeView;
  readonly currentText: () => string;
}) {
  const { environmentId, path, intel, buffer, view } = options;
  const serverState = intel.server?.state;
  const enabled =
    options.active &&
    path !== null &&
    intel.server?.features?.diagnostics === true &&
    serverState !== "failed";
  // Kept with the file they are for: another file, or the feature off, shows none of them.
  const [answered, setAnswered] = useState<{
    readonly path: string | null;
    readonly diagnostics: ReadonlyArray<CodeDiagnostic>;
  }>({ path: null, diagnostics: NO_PROBLEMS });
  const diagnostics = enabled && answered.path === path ? answered.diagnostics : NO_PROBLEMS;
  const request = useRef<{ seq: number; controller: AbortController | null }>({
    seq: 0,
    controller: null,
  });

  const mark = (next: ReadonlyArray<CodeDiagnostic>) =>
    view.editor()?.setMarkers?.(
      next.map((diagnostic) => ({
        start: diagnostic.range.start,
        end: diagnostic.range.end,
        severity: diagnostic.severity,
        message: diagnostic.message,
        ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
      })),
    );

  const currentText = useStableCallback(options.currentText);
  const ask = useEffectEvent(async () => {
    if (!enabled) return;
    request.current.seq += 1;
    request.current.controller?.abort();
    const controller = new AbortController();
    request.current.controller = controller;
    const seq = request.current.seq;
    const asked = currentText();
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.diagnostics,
      { environmentId, input: { document: buffer.document(asked) } },
      { reportFailure: false, reportDefect: false, signal: controller.signal },
    );
    if (request.current.seq !== seq) return;
    request.current.controller = null;
    // Only an answer for the text on screen replaces the marks; the next edit asks again.
    if (result._tag === "Success" && result.value.revision === fileContentRevision(currentText())) {
      setAnswered({ path, diagnostics: result.value.diagnostics });
      mark(result.value.diagnostics);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the language server about the text on screen a moment after it stops changing
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => void ask(), EDIT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- An edit or a new server state asks again.
  }, [enabled, options.text, serverState]);

  const clear = useEffectEvent(() => {
    request.current.seq += 1;
    request.current.controller?.abort();
    mark(NO_PROBLEMS);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a stopped server or another file takes its marks with it
  useEffect(() => {
    if (!enabled) return;
    return () => clear();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Another file clears what the last one painted.
  }, [enabled, path]);

  const goToNext = useEffectEvent(() => {
    const caret = view.caret() ?? { line: 0, character: 0 };
    const next = nextProblem(diagnostics, caret);
    const editor = view.editor();
    if (next === null || editor === null) return;
    editor.focus({ lineNumber: next.range.start.line + 1, character: next.range.start.character });
    view.hint(next.range.start, next.message);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers F2 with the window shortcut dispatcher while the viewer has focus
  useEffect(() => {
    const surface = view.surface();
    if (!enabled || surface === null) return;
    return registerCommands(
      {
        "code.nextProblem": (event: KeyboardEvent) => {
          event.preventDefault();
          goToNext();
          return true;
        },
      },
      { capture: true, when: () => surface.contains(document.activeElement) },
    );
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the surface is the viewer's own and lives as long as it.
  }, [enabled]);

  return { count: countProblems(diagnostics), goToNext: () => goToNext() };
}

const capped = (count: number) => (count > 99 ? "99+" : String(count));

/** The file's errors and warnings, left of the server chip; nothing when it is clean. */
export function CodeProblemCount(props: {
  readonly count: ProblemCount;
  readonly onNext: () => void;
}) {
  const gt = useGT();
  const { errors, warnings } = props.count;
  if (errors === 0 && warnings === 0) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="shrink-0"
      aria-label={gt`${{ errors }} errors, ${{ warnings }} warnings. Go to the next problem`}
      onClick={props.onNext}
    >
      <span className="flex items-center gap-1.5 tabular-nums">
        {errors > 0 ? (
          <span className="flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
            {capped(errors)}
          </span>
        ) : null}
        {warnings > 0 ? (
          <span className="flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-warning" aria-hidden />
            {capped(warnings)}
          </span>
        ) : null}
      </span>
    </Button>
  );
}
