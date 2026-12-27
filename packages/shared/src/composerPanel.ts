import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  ThreadComposerPanel,
} from "@t3tools/contracts";

import { latestExecutedRun } from "./orchestrationV2ThreadError.ts";

export const COMPOSER_PANEL_MIN_HEIGHT = 60;
export const COMPOSER_PANEL_MAX_HEIGHT = 384;

export function clampComposerPanelHeight(height: number): number {
  return Math.min(
    COMPOSER_PANEL_MAX_HEIGHT,
    Math.max(COMPOSER_PANEL_MIN_HEIGHT, Math.round(height)),
  );
}

export function storedComposerPanel(
  thread: Pick<OrchestrationV2AppThread, "composerPanel">,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ThreadComposerPanel | null {
  const stored = thread.composerPanel ?? null;
  if (stored === null) return null;
  const latest = latestExecutedRun(runs);
  return latest?.id === stored.runId && latest.status !== "rolled_back" ? stored : null;
}

export interface ComposerPanelFillState {
  readonly filled: string;
  readonly separator: string;
}

function separatorAfter(prefix: string): string {
  if (prefix.endsWith("\n\n")) return "";
  if (prefix.endsWith("\n")) return "\n";
  return "\n\n";
}

function normalizeFillBoundaries(rawFill: string): string {
  const normalized = rawFill.replaceAll("\r\n", "\n");
  if (normalized.trim() === "") return "";
  const trimmed = normalized.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return trimmed.includes("\n") ? trimmed : trimmed.trimStart();
}

export function remainingComposerPanelFillChars(
  current: string,
  previous: ComposerPanelFillState | null,
  maxTotalChars: number,
): number {
  if (previous !== null && previous.filled !== "") {
    if (current === previous.filled) return maxTotalChars;
    const trailing = `${previous.separator}${previous.filled}`;
    if (previous.separator !== "" && current.endsWith(trailing)) {
      const prefix = current.slice(0, -trailing.length);
      if (prefix.trim() === "") return maxTotalChars;
      return Math.max(0, maxTotalChars - prefix.length - previous.separator.length);
    }
    if (previous.separator === "" && current.endsWith(`\n${previous.filled}`)) {
      const prefix = current.slice(0, -previous.filled.length);
      return Math.max(0, maxTotalChars - prefix.length);
    }
  }
  if (current.trim() === "") return maxTotalChars;
  return Math.max(0, maxTotalChars - current.length - separatorAfter(current).length);
}

export function applyComposerPanelFill(
  current: string,
  rawFill: string,
  previous: ComposerPanelFillState | null,
): { readonly text: string; readonly state: ComposerPanelFillState | null } {
  const nextFill = normalizeFillBoundaries(rawFill);

  const apply = (): { readonly text: string; readonly state: ComposerPanelFillState | null } => {
    if (previous !== null && previous.filled !== "") {
      if (current === previous.filled) {
        return nextFill === ""
          ? { text: "", state: previous }
          : { text: nextFill, state: { filled: nextFill, separator: "" } };
      }
      const trailing = `${previous.separator}${previous.filled}`;
      if (previous.separator !== "" && current.endsWith(trailing)) {
        const prefix = current.slice(0, -trailing.length);
        if (nextFill === "") return { text: prefix, state: previous };
        if (prefix.trim() === "") {
          return { text: nextFill, state: { filled: nextFill, separator: "" } };
        }
        return {
          text: `${prefix}${previous.separator}${nextFill}`,
          state: { filled: nextFill, separator: previous.separator },
        };
      }
      if (previous.separator === "" && current.endsWith(`\n${previous.filled}`)) {
        const prefix = current.slice(0, -previous.filled.length);
        if (nextFill === "") return { text: prefix, state: previous };
        return {
          text: `${prefix}${nextFill}`,
          state: { filled: nextFill, separator: "" },
        };
      }
    }

    if (nextFill === "") return { text: current, state: previous };
    if (current.trim() === "") {
      return { text: nextFill, state: { filled: nextFill, separator: "" } };
    }
    const separator = separatorAfter(current);
    return {
      text: `${current}${separator}${nextFill}`,
      state: { filled: nextFill, separator },
    };
  };

  const result = apply();
  if (
    /^\/(?!\u2060)[^\s/]+(?:$|\s)/.test(nextFill) &&
    result.text.trimStart().startsWith("/") &&
    !current.trimStart().startsWith("/")
  ) {
    return { text: current, state: previous };
  }
  return result;
}
