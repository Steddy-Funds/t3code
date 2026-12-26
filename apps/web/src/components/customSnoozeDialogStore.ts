import { type M, msg } from "gt-react";
import { create } from "zustand";

import { getClientSettings } from "../hooks/useSettings";
import { endGlintChain, isGlintAvailable, presentGlint } from "../lib/glint";

export type SnoozeChoice = { readonly snoozedUntil: string };
export type CustomSnoozeSubject = "thread" | "mail";
type Request = {
  readonly subject: CustomSnoozeSubject;
  readonly label?: string;
  readonly resolve: (choice: SnoozeChoice | null) => void;
};

export const useCustomSnoozeRequest = create<{ request: Request | null }>(() => ({
  request: null,
}));

/**
 * Asks for a custom snooze time. With `native` and Glint's native dialogs on, its "Time from now"
 * dial opens at the anchor; otherwise, or when the helper fails, the web dialog does. The caller
 * passes the resolver because the dial must open in the same press, before any await.
 */
export async function requestCustomSnooze(native?: {
  readonly anchor: Element | { readonly x: number; readonly y: number } | null;
  readonly m: M;
  readonly chain?: boolean;
  readonly subject?: CustomSnoozeSubject;
  readonly label?: string;
  readonly signal?: AbortSignal;
}): Promise<SnoozeChoice | null> {
  const subject = native?.subject ?? "thread";
  const signal = native?.signal;
  if (signal?.aborted) return null;
  if (native?.anchor && isGlintAvailable()) {
    const outcome = await presentGlint(
      "timeFromNow",
      native.anchor,
      { title: native.m(subject === "mail" ? msg("Put off until") : msg("Snooze until")) },
      // Held after its result so the Why-snooze prompt opens in the same panel.
      { chain: native.chain ?? getClientSettings().snoozeReasonPromptEnabled },
    );
    if (signal?.aborted) {
      endGlintChain();
      return null;
    }
    if (outcome.type === "cancelled") return null;
    const until = outcome.type === "result" ? Date.parse(outcome.value.date) : Number.NaN;
    if (until > Date.now()) return { snoozedUntil: new Date(until).toISOString() };
    endGlintChain();
  }
  useCustomSnoozeRequest.getState().request?.resolve(null);
  if (signal?.aborted) return null;
  return new Promise((resolve) => {
    let settled = false;
    let request: Request;
    const done = (choice: SnoozeChoice | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(choice);
    };
    const onAbort = () => {
      if (useCustomSnoozeRequest.getState().request === request) {
        useCustomSnoozeRequest.setState({ request: null });
      }
      done(null);
    };
    request = {
      subject,
      ...(native?.label === undefined ? {} : { label: native.label }),
      resolve: done,
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    useCustomSnoozeRequest.setState({ request });
  });
}

export function finishCustomSnooze(choice: SnoozeChoice | null) {
  const request = useCustomSnoozeRequest.getState().request;
  useCustomSnoozeRequest.setState({ request: null });
  request?.resolve(choice);
}
