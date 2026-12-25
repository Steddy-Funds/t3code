import { useAtomValue } from "@effect/atom-react";
import {
  threadBudgetNoticeLine,
  threadBudgetNoticeText,
} from "@t3tools/client-runtime/state/threadBudgetNotice";
import type { EnvironmentId, ScopedThreadRef, ThreadBudgetNotice } from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentIdentitiesAtom, environmentPresentations } from "../../state/presentation";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { WorkLogIconSlot, WorkLogPressable } from "./work-log-layout";

const NO_PRESENTATION = Atom.make(null);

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
  const { machine, openThread } = useThreadAbove(props.environmentId, props.notice);
  const line = threadBudgetNoticeLine(props.notice, props.at, format, m, () => machine);
  const { link } = line;
  const isStopped = props.notice.kind === "stopped";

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

function useThreadAbove(environmentId: EnvironmentId, notice: ThreadBudgetNotice) {
  const open = useOpenLinkedThread();
  const openRead = useOpenLinkedThreadRead();
  const above = notice.kind === "stopped" ? notice.above : null;
  const elsewhere =
    above !== null && above.environmentId !== environmentId ? above.environmentId : null;
  const phase = useAtomValue(
    elsewhere === null ? NO_PRESENTATION : environmentPresentations.presentationAtom(elsewhere),
    (environment) => environment?.connection.phase ?? null,
  );
  const ownName = useAtomValue(
    environmentIdentitiesAtom,
    (machines) =>
      machines.find((machine) => machine.environmentId === above?.environmentId)?.label ?? null,
  );
  const readsThrough = elsewhere !== null && phase !== "connected" ? elsewhere : null;
  const linkedNames = useLinkedEnvironments(
    readsThrough === null ? null : environmentId,
    readsThrough === null ? [] : [readsThrough],
  );
  const linkedName = readsThrough === null ? undefined : linkedNames.get(readsThrough);
  return {
    machine: ownName ?? linkedName ?? null,
    openThread: (thread: ScopedThreadRef) => {
      if (linkedName === undefined) open(thread);
      else {
        openRead(
          thread,
          { viaEnvironmentId: environmentId, label: linkedName },
          above?.title || null,
        );
      }
    },
  };
}
