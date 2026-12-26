import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthClientSession,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useNowMinuteMs } from "../../lib/clock";
import { authEnvironment } from "../../state/auth";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

type LinkThatStopsThreads = AuthClientSession & { readonly stoppedThreads: number };

const stopsThreads = (session: AuthClientSession): session is LinkThatStopsThreads =>
  (session.stoppedThreads ?? 0) > 0;

const linkName = ({ client, subject }: AuthClientSession) => client.label ?? subject;

export function RanOutLinksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const access = useEnvironmentQuery(
    canRead
      ? authEnvironment.accessChanges({ environmentId: props.environmentId, input: null })
      : null,
  );
  const links =
    access.data?.type === "snapshot" ? access.data.payload.clientSessions.filter(stopsThreads) : [];
  const serverNowMs = toServerClock(props.environmentId, useNowMinuteMs(links.length > 0));
  const ranOut = links.filter(
    (link) => !link.connected && DateTime.toEpochMillis(link.expiresAt) <= serverNowMs,
  );
  if (ranOut.length === 0) return null;
  return (
    <View className="mt-5">
      <SettingsSection title={gt`Linked to ${{ environment: props.environmentLabel }}`}>
        {ranOut.map((link) => (
          <RanOutLinkRow key={link.sessionId} environmentId={props.environmentId} link={link} />
        ))}
      </SettingsSection>
    </View>
  );
}

function RanOutLinkRow(props: {
  readonly environmentId: EnvironmentId;
  readonly link: LinkThatStopsThreads;
}) {
  const { environmentId, link } = props;
  const gt = useGT();
  const m = useMessages();
  const canRemove = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const revoke = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const [isRemoving, setIsRemoving] = useState(false);
  const name = linkName(link);

  const remove = async () => {
    setIsRemoving(true);
    const result = await revoke({ environmentId, input: { sessionId: link.sessionId } });
    setIsRemoving(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not remove the link`, atomCommandFailureMessage(result, m));
    }
  };

  return (
    <ListRowLayout
      icon="link"
      label={name}
      meta={
        <Text textRole="footnote" className="text-warning-foreground">
          {gt`${plural(
            { count: link.stoppedThreads },
            {
              one: part`This link ran out but still stops ${{ count: link.stoppedThreads }} thread.`,
              other: part`This link ran out but still stops ${{ count: link.stoppedThreads }} threads.`,
            },
          )}`}
        </Text>
      }
      accessory={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove ${{ name }}`}
          disabled={!canRemove || isRemoving}
          onPress={() =>
            void Dialog.confirm({
              title: gt`Remove ${{ name }}?`,
              message: gt`${plural(
                { count: link.stoppedThreads },
                {
                  one: part`${{ count: link.stoppedThreads }} thread that a budget there stopped goes on in 2 minutes, with its agents.`,
                  other: part`${{ count: link.stoppedThreads }} threads that a budget there stopped go on in 2 minutes, with their agents.`,
                },
              )}`,
              confirmText: gt({ context: "verb, removes a link to another machine" })`Remove`,
              destructive: true,
              onConfirm: () => void remove(),
            })
          }
          className="rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
        >
          <Text className="font-t3-medium text-xs text-danger-foreground">
            <T context="verb, removes a link to another machine">Remove</T>
          </Text>
        </Pressable>
      }
    />
  );
}
