import { type M, msg } from "gt-react";
import { create } from "zustand";

import { getClientSettings } from "../hooks/useSettings";
import { endGlintChain, isGlintAvailable, presentGlint } from "../lib/glint";

export type SnoozeChoice = { readonly snoozedUntil: string };
export type CustomSnoozeSubject = "thread" | "mail";
type Request = {
  readonly subject: CustomSnoozeSubject;
  readonly resolve: (choice: SnoozeChoice | null) => void;
};

export const useCustomSnoozeRequest = create<{ request: Request | null }>(() => ({
  request: null,
}));

export async function requestCustomSnooze(native?: {
  readonly anchor: Element | { readonly x: number; readonly y: number } | null;
  readonly m: M;
  readonly chain?: boolean;
  readonly subject?: CustomSnoozeSubject;
}): Promise<SnoozeChoice | null> {
  const subject = native?.subject ?? "thread";
  if (native?.anchor && isGlintAvailable()) {
    const outcome = await presentGlint(
      "timeFromNow",
      native.anchor,
      { title: native.m(subject === "mail" ? msg("Put off until") : msg("Snooze until")) },
      { chain: native.chain ?? getClientSettings().snoozeReasonPromptEnabled },
    );
    if (outcome.type === "cancelled") return null;
    const until = outcome.type === "result" ? Date.parse(outcome.value.date) : Number.NaN;
    if (until > Date.now()) return { snoozedUntil: new Date(until).toISOString() };
    endGlintChain();
  }
  useCustomSnoozeRequest.getState().request?.resolve(null);
  return new Promise((resolve) =>
    useCustomSnoozeRequest.setState({ request: { subject, resolve } }),
  );
}

export function finishCustomSnooze(choice: SnoozeChoice | null) {
  const request = useCustomSnoozeRequest.getState().request;
  useCustomSnoozeRequest.setState({ request: null });
  request?.resolve(choice);
}
