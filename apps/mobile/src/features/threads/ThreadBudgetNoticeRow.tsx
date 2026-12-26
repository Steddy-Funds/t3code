import {
  threadBudgetNoticeLine,
  threadBudgetNoticeText,
} from "@t3tools/client-runtime/state/threadBudgetNotice";
import type { EnvironmentId, ScopedThreadRef, ThreadBudgetNotice } from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { useThreadAbove } from "./useThreadAbove";
import { WorkLogIconSlot, WorkLogPressable } from "./work-log-layout";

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
  const above = props.notice.kind === "stopped" ? props.notice.above : null;
  const { machine, linked } = useThreadAbove(props.environmentId, above);
  const open = useOpenLinkedThread();
  const openRead = useOpenLinkedThreadRead();
  const line = threadBudgetNoticeLine(props.notice, props.at, format, m, () => machine);
  const { link } = line;
  const isStopped = props.notice.kind === "stopped";
  const openThread = (thread: ScopedThreadRef) =>
    linked === null ? open(thread) : openRead(thread, linked, above?.title || null);

  return (
    <WorkLogPressable
      accessibilityRole={link === null ? "text" : "link"}
      accessibilityLabel={threadBudgetNoticeText(line)}
      accessibilityHint={
        link === null ? gt`Long press to copy.` : gt`Opens the thread above. Long press to copy.`
      }
      onPress={link === null ? undefined : () => openThread(link.thread)}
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
        {link === null ? null : (
          <Text className="font-t3-medium text-sm text-foreground underline">{link.title}</Text>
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
