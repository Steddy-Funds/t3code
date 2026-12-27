import { useAtomValue } from "@effect/atom-react";
import {
  canBackSignMessage,
  resolveMessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type { EnvironmentId, UnsignedMessageSummary } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { identityEnvironment } from "../../../state/server";
import { useEnvironmentRoster, useOffersSignedMessages } from "../../../state/signedMessages";
import { useThreadOutboxMessages } from "../../../state/use-thread-outbox";
import { ProofDetailsSheet } from "../../threads/MessageStandingMark";
import { SettingsSection } from "./SettingsSection";

export function UnsignedMessagesSection({
  environmentId,
  hostLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly hostLabel?: string | undefined;
}) {
  const gt = useGT();
  const offers = useOffersSignedMessages(environmentId);
  const canRead = useAtomValue(identityEnvironment.getConfirmPayload.permissionAtom(environmentId));
  if (!offers || !canRead) return null;

  return (
    <SettingsSection
      title={
        hostLabel === undefined
          ? gt`Unsigned messages`
          : // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the specified host separator in the Identity heading.
            gt`Unsigned messages — ${{ host: hostLabel }}`
      }
    >
      <UnsignedPage key={environmentId} environmentId={environmentId} />
    </SettingsSection>
  );
}

function UnsignedPage({
  environmentId,
  cursor,
  hasPriorItems = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly cursor?: string;
  readonly hasPriorItems?: boolean;
}) {
  const gt = useGT();
  const roster = useEnvironmentRoster(environmentId);
  const outbox = useThreadOutboxMessages();
  const [selected, setSelected] = useState<UnsignedMessageSummary | null>(null);
  const [more, setMore] = useState(false);
  const page = useEnvironmentQuery(
    identityEnvironment.unsignedMessages({
      environmentId,
      input: cursor ? { cursor, limit: 100 } : {},
    }),
  );
  const items = page.data?.items.filter(
    (item) =>
      item.environmentId === environmentId &&
      canBackSignMessage({ ...item, role: "user", id: item.messageId }) &&
      !outbox[scopedThreadKey(environmentId, item.threadId)]?.some(
        (queued) => queued.messageId === item.messageId,
      ),
  );
  const next = page.data?.nextCursor;
  if (page.error)
    return (
      <View className="gap-2 bg-danger/10 p-4">
        <Text className="text-sm text-danger">{page.error}</Text>
        <Button label={gt`Refresh`} onPress={page.refresh} size="compact" />
      </View>
    );
  if (!items)
    return (
      <Text className="p-4 text-sm text-foreground-muted">
        <T>Loading messages…</T>
      </Text>
    );
  return (
    <>
      {items.map((item, index) => (
        <Pressable
          accessibilityRole="button"
          key={JSON.stringify([item.threadId, item.messageId])}
          onPress={() => setSelected(item)}
          className={`gap-1 px-4 py-3 active:opacity-70 ${index > 0 || hasPriorItems ? "border-t border-border-subtle" : ""}`}
        >
          <Text numberOfLines={1} className="font-t3-medium text-sm">
            {item.threadTitle}
          </Text>
          <Text numberOfLines={2} className="text-sm text-foreground-secondary">
            {item.text || gt`Attachments`}
          </Text>
        </Pressable>
      ))}
      {next ? (
        more || items.length === 0 ? (
          <UnsignedPage
            key={next}
            environmentId={environmentId}
            cursor={next}
            hasPriorItems={hasPriorItems || items.length > 0}
          />
        ) : (
          <Button label={gt`Load more`} fullWidth tone="text" onPress={() => setMore(true)} />
        )
      ) : !hasPriorItems && items.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          <T>No unsigned messages</T>
        </Text>
      ) : null}
      {selected ? (
        <ProofDetailsSheet
          environmentId={environmentId}
          display={resolveMessageStandingDisplay({ message: { createdBy: "user" }, roster })}
          createdAt={selected.sentAt}
          clientSurface={selected.clientSurface}
          creationSource={selected.creationSource}
          backSignTarget={selected}
          onRefresh={page.refresh}
          onClose={() => setSelected((current) => (current === selected ? null : current))}
        />
      ) : null}
    </>
  );
}
