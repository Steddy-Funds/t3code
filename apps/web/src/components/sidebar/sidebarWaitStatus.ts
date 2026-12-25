import {
  resolveThreadWait,
  type ThreadWaitReason,
} from "@t3tools/client-runtime/state/thread-relationships";

import { UnplugIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";

export const WAIT_STATUS_ICONS = {
  pull_request: PullRequestGlyph.pullRequest,
  agents_offline: UnplugIcon,
} as const;

type WaitStatus = {
  readonly label: string;
  readonly icon: keyof typeof WAIT_STATUS_ICONS;
  readonly className: string;
};

/** Waits that name themselves in the status slot; any other wait reads Waiting. */
const NAMED_WAITS: Partial<Record<ThreadWaitReason, Omit<WaitStatus, "label">>> = {
  pull_request: { icon: "pull_request", className: "text-muted-foreground" },
  agents_offline: { icon: "agents_offline", className: "text-muted-foreground" },
};

export function resolveWaitStatus(
  thread: Parameters<typeof resolveThreadWait>[0],
  resolve: MessageResolver,
): WaitStatus | null {
  const wait = resolveThreadWait(thread, resolve);
  const named = NAMED_WAITS[wait.reason];
  return named ? { ...named, label: wait.label } : null;
}
