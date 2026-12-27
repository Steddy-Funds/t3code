import { useAtomValue } from "@effect/atom-react";
import { NavigationContext, StackActions } from "@react-navigation/native";
import { resolveSigningSendState } from "@t3tools/client-runtime/signed-message-ui";
import type { EnvironmentId, MailDetail } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import {
  resolveMobileSigningKey,
  useEnvironmentRoster,
  useMobileSigningKeysLoadState,
  useOffersSignedMessages,
  useSignedMessagesOnly,
  useSignedOnlyRecipient,
} from "../../state/signedMessages";

export interface MailSigningControl {
  readonly error: string | undefined;
  readonly retry: (sendUnsigned: boolean) => void;
  readonly dismiss: () => void;
}

export function MailSigningBanner({
  environmentId,
  mails,
  signing,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly mails: ReadonlyArray<MailDetail>;
  readonly signing?: MailSigningControl | undefined;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useContext(NavigationContext);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const recipients = mails.flatMap(({ origin: { claimed }, policyTarget }) => [
    ...(claimed.thread && claimed.origin !== "external" ? [claimed.environmentId] : []),
    ...(policyTarget ? [environmentId] : []),
  ]);
  const uniqueRecipients = [...new Set(recipients)];
  const strict = useSignedOnlyRecipient(
    uniqueRecipients.filter(
      (id) => presentations.get(id)?.serverConfig?.settings.signedMessagesOnly === true,
    ),
  );
  const target =
    strict ??
    uniqueRecipients.find((id) => presentations.get(id)?.serverConfig != null) ??
    environmentId;

  const keys = useMobileSigningKeysLoadState();
  const roster = useEnvironmentRoster(target);
  const mailboxConfig =
    useAtomValue(serverEnvironment.configValueAtom(environmentId)) ??
    presentations.get(environmentId)?.serverConfig;
  const mailboxSupportsSigning =
    mailboxConfig == null || mailboxConfig.environment.capabilities.mailboxSignedReplies === true;
  const offersSignedMessages = useOffersSignedMessages(target) && mailboxSupportsSigning;
  const signedMessagesOnly = useSignedMessagesOnly(target);

  if (recipients.length === 0 && signing?.error === undefined) return null;

  if (signing?.error !== undefined) {
    const trimmed = signing.error.trim();
    const title = /^(Couldn['’]t sign|Could not sign)/i.test(trimmed)
      ? trimmed
      : gt`Couldn't sign: ${{ detail: trimmed }}`;
    return (
      <View className="gap-2 rounded-xl border border-warning-border bg-warning px-3 py-2">
        <View className="flex-row items-start gap-2">
          <View className="pt-0.5">
            <SymbolView
              name="exclamationmark.triangle"
              size={14}
              tintColorClassName="accent-warning-foreground"
              type="monochrome"
            />
          </View>
          <Text
            accessibilityRole="alert"
            textRole="footnote"
            className="min-w-0 flex-1 text-warning-foreground"
          >
            {title}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss`}
            onPress={() => signing.dismiss()}
            hitSlop={10}
            className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
          >
            <SymbolView name="xmark" size={12} tintColorClassName="accent-warning-foreground" />
          </Pressable>
        </View>
        <View className="flex-row flex-wrap items-center justify-end gap-2">
          {!signedMessagesOnly ? (
            <Button
              label={gt`Send unsigned`}
              size="compact"
              tone="text"
              disabled={disabled}
              onPress={() => signing.retry(true)}
            />
          ) : null}
          <Button
            label={gt`Try again`}
            size="compact"
            tone="secondary"
            disabled={disabled}
            onPress={() => signing.retry(false)}
          />
        </View>
      </View>
    );
  }

  const state = resolveSigningSendState({
    offersSignedMessages,
    signedMessagesOnly,
    roster,
    key:
      keys.status === "ready"
        ? resolveMobileSigningKey(keys.state, { environmentId: target })
        : keys.status,
  });
  const rawAlert =
    state.status === "blocked" && state.showAlert !== false ? messages(state.reason) : null;
  const targetPresentation = presentations.get(target);
  const targetLabel =
    targetPresentation?.entry.target.label.trim() ||
    targetPresentation?.serverConfig?.environment.label.trim() ||
    null;
  const signingAlert =
    rawAlert !== null && uniqueRecipients.length > 1 && targetLabel !== null
      ? `${targetLabel}: ${rawAlert}`
      : rawAlert;
  if (signingAlert === null && state.status !== "untrusted") return null;

  const openIdentity = () => {
    Keyboard.dismiss();
    navigation?.dispatch(StackActions.push("SettingsIdentity"));
  };

  return (
    <View
      className={
        signingAlert !== null
          ? "flex-row items-center gap-1.5 rounded-xl border border-warning-border bg-warning px-3 py-1.5"
          : "flex-row items-center gap-1.5 px-1 py-0.5"
      }
    >
      <SymbolView
        name="exclamationmark.shield"
        size={13}
        tintColorClassName="accent-warning-foreground"
        type="monochrome"
      />
      <Text
        accessibilityRole={signingAlert !== null ? "alert" : undefined}
        className="min-w-0 flex-1 text-xs text-warning-foreground"
      >
        {signingAlert ?? gt`Signing with an untrusted key`}
      </Text>
      {signingAlert !== null ? (
        <Button label={gt`Identity`} size="compact" tone="text" onPress={openIdentity} />
      ) : null}
    </View>
  );
}
