import { useAtomValue } from "@effect/atom-react";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type PredictionAsk,
  type PredictionEdit,
  type PredictOutcome,
  PredictionSession,
} from "@t3tools/client-runtime/state/edit-prediction";
import {
  type CodeDocument,
  EDIT_PREDICTION_HISTORY_DIFF_MAX_LENGTH,
  EDIT_PREDICTION_MAX_HISTORY,
  type EditPredictionErrorReason,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import type { EditPredictRequest, EditorOptions } from "@pierre/diffs/edit";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { recentFileList, useCodeSymbolsStore } from "~/state/codeSymbols";
import { editPredictionEnvironment } from "~/state/editPrediction";
import { useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useRightPanelStore } from "~/rightPanelStore";

import { codeNavigationThreadKey } from "./navigation";

/** The user's pick inside their "maybe 100 milliseconds, 150 milliseconds". */
export const PREDICTION_DEBOUNCE_MS = 120;
const RECENT_FILES = 3;
const NO_FILES: ReadonlyArray<string> = [];

type EditPredictionOption = NonNullable<
  EditorOptions<"file", unknown, undefined>["editPrediction"]
>;

export interface EditPrediction {
  /** The editor's option; undefined while tab completion is off for this file. Stable per file. */
  readonly option: EditPredictionOption | undefined;
  /** Every edit the editor reports. */
  readonly onEdit: (edit: PredictionEdit) => void;
  /** The header's chip while the model API is broken. */
  readonly chip: React.ReactNode;
  /** A guess shows: Tab is its, even over the completion list (which keeps Enter). */
  readonly showing: () => boolean;
  /** What the shown guess writes, for the completion list to rank first. */
  readonly predictedIdentifiers: () => ReadonlyArray<string>;
}

/** The caret and its line, read from the editor's excerpt: the request itself carries no text. */
export function caretOf(request: EditPredictRequest) {
  const before = request.excerptText.slice(0, request.cursorOffsetInExcerpt);
  const lineBreaks = before.match(/\r\n|\r|\n/g)?.length ?? 0;
  const lineStart = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1;
  const rest = request.excerptText.slice(lineStart);
  const lineEnd = rest.search(/\r|\n/);
  return {
    caret: {
      line: request.excerptStartLine + lineBreaks,
      character: request.cursorOffsetInExcerpt - lineStart,
    },
    lineText: lineEnd === -1 ? rest : rest.slice(0, lineEnd),
  };
}

const outcomeOf = (result: Awaited<ReturnType<typeof runAtomCommand>>): PredictOutcome => {
  if (result._tag === "Success") {
    return {
      _tag: "ok",
      result: result.value as Extract<PredictOutcome, { _tag: "ok" }>["result"],
    };
  }
  const failure = squashAtomCommandFailure(result) as
    | {
        readonly _tag?: string;
        readonly reason?: EditPredictionErrorReason;
        readonly retryAt?: number;
      }
    | undefined;
  if (failure?._tag === "EditPredictionError" && failure.reason !== undefined) {
    return { _tag: "failed", reason: failure.reason, retryAt: failure.retryAt };
  }
  return { _tag: "interrupted" };
};

export interface PredictionSessionOptions {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly editable: boolean;
  /** The document a request names for the text now: the synced buffer once there is one. */
  readonly document: (text: string) => CodeDocument;
  readonly text: () => string;
  /** Another owner holds Tab (an open completion list): a guess landing then waits a keystroke. */
  readonly holdWhile?: () => boolean;
}

export interface TabCompletionFailure {
  readonly reason: EditPredictionErrorReason;
  readonly model: string;
  readonly onRetry: () => void;
}

export function usePredictionSession(
  options: PredictionSessionOptions & {
    /** A new block can have the same scratch name after switching drafts. */
    readonly generation?: number | undefined;
    readonly paused?: boolean;
  },
) {
  const { environmentId, cwd, path, threadRef, editable } = options;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.tabCompletion;
  const allowed = useAtomValue(editPredictionEnvironment.predict.permissionAtom(environmentId));
  // A touch keyboard has no Tab: a guess there could be read and never taken.
  const coarse = useMediaQuery({ pointer: "coarse" });
  const hovers = useMediaQuery("(hover: hover)");
  const touchOnly = coarse && !hovers;
  const on = settings?.enabled === true && allowed && editable && path !== null && !touchOnly;

  const threadKey = on && threadRef !== null ? codeNavigationThreadKey(threadRef) : null;
  const recorded = useCodeSymbolsStore((state) =>
    threadKey === null ? NO_FILES : (state.recentFilesByThreadKey[threadKey] ?? NO_FILES),
  );
  const panel = useRightPanelStore((state) =>
    threadKey === null ? undefined : state.byThreadKey[threadKey],
  );
  const recentFiles = recentFileList(recorded, panel)
    .filter((entry) => entry !== path)
    .slice(0, RECENT_FILES);
  // The quiet shell skips streaming timestamps: the chat block refetches per message, not per token.
  const shell = useQuietThreadShell(on ? threadRef : null);
  const threadId = threadRef?.threadId;
  const chatRevision = `${shell?.latestUserMessageAt ?? ""}|${shell?.latestRun?.completedAt ?? ""}`;

  const [broken, setBroken] = useState<{ key: string; reason: EditPredictionErrorReason } | null>(
    null,
  );
  const latest = useStableCallback(() => options);
  const active = useRef<PredictionSession | null>(null);

  // A new model or generator starts a new session, and with it a clean backoff.
  const documentKey = on
    ? `${environmentId}\n${cwd}\n${path}\n${settings?.generatorId ?? ""}\n${settings?.model ?? ""}\n${options.generation ?? ""}`
    : null;
  const key = options.paused ? null : documentKey;
  const reportFailure = useStableCallback(
    (session: PredictionSession, reason: EditPredictionErrorReason | null) => {
      if (key !== null && active.current === session) {
        setBroken(reason === null ? null : { key, reason });
      }
    },
  );
  const open = () => {
    if (key === null) return null;
    const session = new PredictionSession({
      predict: async (input, signal) =>
        outcomeOf(
          await runAtomCommand(
            appAtomRegistry,
            editPredictionEnvironment.predict,
            { environmentId, input },
            { reportFailure: false, reportDefect: false, signal },
          ),
        ),
      now: () => Date.now(),
      setTimer: (run, ms) => window.setTimeout(run, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
      onBroken: (state) => reportFailure(session, state?.reason ?? null),
      holdWhile: () => latest().holdWhile?.() === true,
    });
    return {
      key,
      session,
      predict: (
        { caret, lineText, history }: Pick<PredictionAsk, "caret" | "lineText" | "history">,
        signal: AbortSignal,
      ) => {
        const host = latest();
        const text = host.text();
        const document = host.document(text);
        signal.addEventListener("abort", () => session.orphan(), { once: true });
        return session.predict(
          {
            document,
            caret,
            lineText,
            revision: document.buffer ?? fileContentRevision(text),
            history: history
              .slice(-EDIT_PREDICTION_MAX_HISTORY)
              .filter(({ diff }) => diff.length <= EDIT_PREDICTION_HISTORY_DIFF_MAX_LENGTH)
              .map(({ diff, source }) => ({ diff, source })),
          },
          signal,
        );
      },
    };
  };
  const [current, setCurrent] = useState(open);
  if ((current?.key ?? null) !== key) setCurrent(open());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a closed editor or a switched-off setting ends its upstream calls on the server
  useEffect(() => {
    if (current === null) return;
    const { session } = current;
    active.current = session;
    return () => {
      active.current = null;
      // Strict Mode may immediately reattach the same session.
      queueMicrotask(() => {
        if (active.current !== session) session.dispose();
      });
    };
  }, [current]);

  const firstLine = (() => {
    const text = options.text();
    const end = text.search(/\r|\n/);
    return end === -1 ? text : text.slice(0, end);
  })();
  const recentKey = recentFiles.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server fetches a file's context when it opens, and again when line 1, the recent files or the thread move on
  useEffect(() => {
    if (key === null || path === null) return;
    const controller = new AbortController();
    const host = latest();
    void runAtomCommand(
      appAtomRegistry,
      editPredictionEnvironment.prepare,
      {
        environmentId,
        input: {
          document: host.document(host.text()),
          firstLine: firstLine.slice(0, 400),
          recentFiles: recentKey === "" ? [] : recentKey.split("\n"),
          ...(threadId === undefined ? {} : { threadId, chatRevision }),
        },
      },
      { reportFailure: false, reportDefect: false, signal: controller.signal },
    );
    return () => controller.abort();
  }, [key, environmentId, path, firstLine, recentKey, threadId, chatRevision, latest]);

  const tabCompletion: TabCompletionFailure | null =
    broken !== null && broken.key === documentKey
      ? {
          reason: broken.reason,
          model: settings?.model ?? "",
          onRetry: () => {
            active.current?.retryNow();
            setBroken(null);
          },
        }
      : null;
  return { current, include: settings?.include, tabCompletion };
}

/** Pierre keeps this option for the lifetime of its session. */
export function useEditPrediction(
  options: PredictionSessionOptions & {
    readonly editorShowing: () => boolean;
  },
): EditPrediction {
  const gt = useGT();
  const { current, include, tabCompletion } = usePredictionSession(options);
  const forEditor = () => {
    if (current === null) return null;
    const option: EditPredictionOption = {
      provider: {
        predict: async (request, context) => {
          const { caret, lineText } = caretOf(request);
          const shown = await current.predict(
            { caret, lineText, history: request.editHistory },
            context.signal,
          );
          return shown ?? { edits: [], newCursor: caret };
        },
      },
      debounceMs: PREDICTION_DEBOUNCE_MS,
      jumps: true,
      jumpLabel: (line) => gt("line {line}", { line }),
      ...(include === undefined ? {} : { include }),
    };
    return { session: current.session, option };
  };
  const [editor, setEditor] = useState(forEditor);
  if (editor?.session !== current?.session) setEditor(forEditor());
  return {
    option: editor?.option,
    onEdit: (edit) => current?.session.noteEdit(edit),
    showing: () => current !== null && options.editorShowing(),
    predictedIdentifiers: () =>
      current !== null && options.editorShowing() ? current.session.predictedIdentifiers() : [],
    chip:
      tabCompletion === null ? null : (
        <TabCompletionChip environmentId={options.environmentId} {...tabCompletion} />
      ),
  };
}

const POPUP_BUTTON: Record<EditPredictionErrorReason, "retry" | "providers" | "labs" | null> = {
  unreachable: "retry",
  key_refused: "providers",
  rate_limited: null,
  model_gone: "labs",
  no_model_api: "providers",
  off: null,
  stale_document: null,
  busy: null,
  failed: null,
};

/** Shown only while predictions fail: once, in the file's header, never at the caret. */
export function TabCompletionChip(
  props: TabCompletionFailure & {
    readonly environmentId: EnvironmentId;
  },
) {
  const gt = useGT();
  const status = useAtomValue(
    editPredictionEnvironment.status({ environmentId: props.environmentId, input: {} }),
  );
  const retryAt =
    status._tag === "Success" && status.value.failure !== null ? status.value.failure.retryAt : 0;
  const message = (() => {
    switch (props.reason) {
      case "unreachable":
        return gt("This server can't reach the model API. It tries again on its own.");
      case "key_refused":
        return gt("The model API refused this server's key.");
      case "rate_limited":
        return retryAt > 0
          ? gt("The model API is rate limited. It tries again at {time}.", {
              time: new Date(retryAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              }),
            })
          : gt("The model API is rate limited. It tries again on its own.");
      case "model_gone":
        return gt("The model API no longer serves {model}.", {
          model: props.model || gt("the chosen model"),
        });
      case "no_model_api":
        return gt("This server has no model API to ask.");
      default:
        return gt("Tab completion stopped working.");
    }
  })();
  const button = POPUP_BUTTON[props.reason];
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0"
            aria-label={gt("Tab completion, paused")}
            data-tab-completion-chip
          />
        }
      >
        <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
        <span className="hidden @min-[480px]/file-surface:inline">{gt("Tab completion")}</span>
        <span className="@min-[480px]/file-surface:hidden">{gt("Tab")}</span>
        <span className="hidden text-muted-foreground @min-[480px]/file-surface:inline">
          {gt("paused")}
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="compact">
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex items-baseline gap-2">
            <span className="font-medium">{gt("Tab completion")}</span>
            <span className="ms-auto text-muted-foreground">{gt("paused")}</span>
          </div>
          <p className="text-muted-foreground">{message}</p>
          {button === null ? null : (
            <div className="flex justify-end gap-2">
              {button === "retry" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    void executeAtomQuery(
                      appAtomRegistry,
                      editPredictionEnvironment.status({
                        environmentId: props.environmentId,
                        input: { retryNow: true },
                      }),
                      { refresh: true, reportFailure: false, reportDefect: false },
                    );
                    props.onRetry();
                  }}
                >
                  {gt("Try now")}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  render={
                    <Link to={button === "labs" ? "/settings/labs" : "/settings/providers"} />
                  }
                >
                  {button === "labs" ? gt("Labs settings") : gt("Providers")}
                </Button>
              )}
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
