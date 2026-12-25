import { useAtomValue } from "@effect/atom-react";
import {
  type ThreadBudgetNoticeLine,
  threadBudgetNoticeLine,
  threadBudgetNoticeText,
} from "@t3tools/client-runtime/state/threadBudgetNotice";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  ThreadBudgetNotice,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { WorkLogIconSlot, WorkLogPressable } from "./work-log-layout";

const NO_PRESENTATION = Atom.make(null);

export function threadBudgetNoticeOf(item: OrchestrationV2TurnItem): ThreadBudgetNotice | null {
  return item.type === "system_notice" ? (item.budget ?? null) : null;
}

export function ThreadBudgetNoticeRow(props: {
  readonly environmentId: EnvironmentId;
  readonly notice: ThreadBudgetNotice;
  readonly at: DateTime.Utc;
  readonly copied: boolean;
  readonly onCopy: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = useMessageTimeFormatter();
  const line = threadBudgetNoticeLine(props.notice, props.at, format, m);
  const openThreadAbove = useOpenThreadAbove(props.environmentId, line.link);
  const isStopped = props.notice.kind === "stopped";

  return (
    <WorkLogPressable
      accessibilityRole={openThreadAbove === undefined ? "text" : "link"}
      accessibilityLabel={threadBudgetNoticeText(line)}
      accessibilityHint={
        openThreadAbove === undefined
          ? gt`Long press to copy.`
          : gt`Opens the thread above. Long press to copy.`
      }
      onPress={openThreadAbove}
      onLongPress={props.onCopy}
    >
      <WorkLogIconSlot>
        <SymbolView
          name={isStopped ? "pause.fill" : "exclamationmark.triangle"}
          size={14}
          tintColorClassName={isStopped ? "accent-warning-foreground" : "accent-icon-subtle"}
          type="monochrome"
        />
      </WorkLogIconSlot>
      <Text
        className={
          isStopped
            ? "min-w-0 flex-1 py-1 text-sm text-foreground"
            : "min-w-0 flex-1 py-1 text-sm text-foreground-muted"
        }
      >
        {line.before}
        {line.link === null ? null : (
          <Text className="font-t3-medium text-sm text-foreground underline">
            {line.link.title}
          </Text>
        )}
        {line.after}
      </Text>
      {props.copied ? (
        <Text className="pr-1 font-t3-medium text-3xs text-adaptive-emerald-600-400">
          <T>Copied</T>
        </Text>
      ) : null}
    </WorkLogPressable>
  );
}

function useOpenThreadAbove(
  environmentId: EnvironmentId,
  link: ThreadBudgetNoticeLine["link"],
): (() => void) | undefined {
  const open = useOpenLinkedThread();
  const openRead = useOpenLinkedThreadRead();
  const thread: ScopedThreadRef | null = link?.thread ?? null;
  const elsewhere =
    thread !== null && thread.environmentId !== environmentId ? thread.environmentId : null;
  const phase = useAtomValue(
    elsewhere === null ? NO_PRESENTATION : environmentPresentations.presentationAtom(elsewhere),
    (environment) => environment?.connection.phase ?? null,
  );
  const readsThrough = elsewhere !== null && phase !== "connected" ? elsewhere : null;
  const labels = useLinkedEnvironments(
    readsThrough === null ? null : environmentId,
    readsThrough === null ? [] : [readsThrough],
  );
  if (link === null || thread === null) return undefined;
  const label = readsThrough === null ? undefined : labels.get(readsThrough);
  const opensRead = readsThrough !== null && (phase === null || label !== undefined);
  return () => {
    if (!opensRead) open(thread);
    else {
      openRead(
        thread,
        { viaEnvironmentId: environmentId, label: label ?? readsThrough },
        link.title,
      );
    }
  };
}
