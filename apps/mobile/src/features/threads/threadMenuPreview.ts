import {
  formatMachineReason,
  machineVerdictText,
} from "@t3tools/client-runtime/state/machineFormat";
import type { MachineIndicator } from "@t3tools/client-runtime/state/machineIndicator";
import type {
  OrchestrationV2ThreadOpeningPrompt,
  PullRequestChecksState,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";
import { msg, type Msg } from "gt-react-native";

import type {
  MenuPreviewContent,
  MenuPreviewLine,
  MenuPreviewSource,
} from "../../components/ui/menuPreview";
import type { MessageResolver } from "../../i18n/messages";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
import { formatCreatedTime, formatDayHeading } from "./threadListCreatedDays";

export interface ThreadMenuPreviewInput {
  readonly registry: Pick<AtomRegistry.AtomRegistry, "get" | "subscribe">;
  readonly thread: {
    readonly title: string;
    readonly createdAt: string;
    readonly branch: string | null;
    readonly pullRequests: ReadonlyArray<Pick<ThreadPullRequestLink, "url" | "snapshot">>;
  };
  readonly projectTitle: string | null;
  readonly machineLabel: string | null;
  readonly pr: ThreadPrPresentation | null;
  readonly machineAtom: Atom.Atom<MachineIndicator>;
  /** Null where no prompt can come: the machine is offline or its server can't send it. */
  readonly openingPromptAtom: Atom.Atom<
    AsyncResult.AsyncResult<OrchestrationV2ThreadOpeningPrompt, unknown>
  > | null;
  readonly m: MessageResolver;
}

const CHECKS: Record<PullRequestChecksState, string | Msg> = {
  passing: msg("Checks passing"),
  failing: msg("Checks failing"),
  pending: msg("Checks pending"),
};

function pullRequestFooter({ thread, pr, m }: ThreadMenuPreviewInput): string | undefined {
  if (pr === null) return undefined;
  if (pr.kind === "stack" || pr.others > 0 || pr.state === null) return pr.accessibilityLabel;
  const status = `#${pr.number} ${pullRequestStatus({ state: pr.state, isDraft: pr.isDraft }, m).label}`;
  const checks =
    pr.state === "open"
      ? thread.pullRequests.find((link) => link.url === pr.url)?.snapshot?.checksState
      : null;
  return checks ? `${status} · ${m(CHECKS[checks])}` : status;
}

function machineNote(view: MachineIndicator, m: MessageResolver): Partial<MenuPreviewLine> {
  if (!view.show) return {};
  const stressed = !view.unreachable && view.verdict === "stressed";
  const note =
    stressed && view.reason ? formatMachineReason(view.reason) : machineVerdictText(view, m);
  return note === null ? {} : { note, noteIsAlert: stressed };
}

export function threadMenuPreview(input: ThreadMenuPreviewInput): MenuPreviewSource {
  const { registry, thread, machineAtom, openingPromptAtom, m } = input;
  const content = (
    machine: Partial<MenuPreviewLine>,
    prompt: { readonly text?: string } | null,
  ): MenuPreviewContent => {
    const time = formatCreatedTime(thread.createdAt);
    const footer = pullRequestFooter(input);
    return {
      title: thread.title,
      lines: [
        ...(time
          ? [
              {
                symbol: "calendar.badge.clock" as const,
                text: m(
                  msg`Started ${{ day: formatDayHeading(thread.createdAt, undefined, m) }}, ${{ time }}`,
                ),
              },
            ]
          : []),
        ...(input.projectTitle ? [{ symbol: "folder" as const, text: input.projectTitle }] : []),
        ...(input.machineLabel
          ? [{ symbol: "desktopcomputer" as const, text: input.machineLabel, ...machine }]
          : []),
        ...(thread.branch
          ? [{ symbol: "arrow.triangle.branch" as const, text: thread.branch }]
          : []),
      ],
      ...(prompt ? { prompt: { label: m(msg("Opening prompt")), ...prompt } } : {}),
      ...(footer ? { footer } : {}),
    };
  };
  const currentPrompt = () => {
    if (openingPromptAtom === null) return null;
    const result = registry.get(openingPromptAtom);
    const answer = Option.getOrNull(AsyncResult.value(result));
    if (answer !== null) {
      const text = answer.text?.trim();
      return text ? { text } : null;
    }
    return AsyncResult.isFailure(result) && !result.waiting ? null : {};
  };
  return {
    initial: () => content({}, openingPromptAtom === null ? null : {}),
    watch: (show) => {
      const update = () =>
        show(content(machineNote(registry.get(machineAtom), m), currentPrompt()));
      const disposers = [
        registry.subscribe(machineAtom, update),
        ...(openingPromptAtom === null ? [] : [registry.subscribe(openingPromptAtom, update)]),
      ];
      update();
      return () => {
        for (const dispose of disposers) dispose();
      };
    },
  };
}
