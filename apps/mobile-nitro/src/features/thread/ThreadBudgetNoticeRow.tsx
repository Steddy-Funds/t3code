import {
  threadBudgetNoticeLine,
  threadBudgetNoticeText,
} from "@t3tools/client-runtime/state/threadBudgetNotice";
import type { ScopedThreadRef, ThreadBudgetNotice } from "@t3tools/contracts";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import type * as DateTime from "effect/DateTime";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useMachineName } from "../../state/peerLinks.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useThreadLinkPress } from "./MessageMarkdown.tsx";

export function ThreadBudgetNoticeRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly notice: ThreadBudgetNotice;
  readonly at: DateTime.Utc;
  readonly onCopy: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const openLink = useThreadLinkPress(props.threadRef);
  const above = props.notice.kind === "stopped" ? props.notice.above : null;
  const machine = useMachineName(above?.environmentId ?? null, props.threadRef.environmentId);
  const line = threadBudgetNoticeLine(
    props.notice,
    props.at,
    formatMessageTimestamp,
    m,
    () => machine,
  );
  const { link } = line;
  const isStopped = props.notice.kind === "stopped";
  return (
    <Pressable
      onPress={() => {
        if (link !== null) openLink(hostedThreadLink(link.thread));
      }}
      onLongPress={props.onCopy}
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 6,
        paddingTop: 4,
        paddingBottom: 4,
      }}
    >
      <View layout={{ width: 20, paddingTop: 2 }}>
        <Icon
          name={isStopped ? "pause" : "exclamationmark.triangle"}
          size={14}
          color={isStopped ? theme.warningForeground : theme.iconSubtle}
        />
      </View>
      <Text fontSize={14} color={isStopped ? theme.foreground : theme.muted} layout={{ flex: 1 }}>
        {threadBudgetNoticeText(line)}
      </Text>
      {link === null ? null : (
        <View layout={{ paddingTop: 3 }}>
          <Icon name="arrow.up.right" size={12} color={theme.iconSubtle} />
        </View>
      )}
    </Pressable>
  );
}
