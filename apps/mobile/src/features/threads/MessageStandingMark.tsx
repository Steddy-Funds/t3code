import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatFingerprint,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  unsignedSourceMessage,
  type MessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  ClientSurface,
  EnvironmentId,
  IdentityRosterSnapshot,
  MessageRef,
  MessageSignature,
  MessageStanding,
  OrchestrationV2CreationSource,
  OverrideRecord,
  RosterKey,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useOpenThreadLink } from "./useOpenThreadLink";

export interface ProofOverrideSummary {
  readonly how: "replaced" | "withdrawn";
  readonly by?: MessageRef | undefined;
  readonly reason?: string | undefined;
}

export function overrideRecordSummary(
  override: OverrideRecord | null | undefined,
): ProofOverrideSummary | null {
  if (!override) return null;
  const reason =
    override.how === "withdrawn" && override.text.trim().length > 0 ? override.text : undefined;
  return {
    how: override.how,
    by: override.by,
    reason,
  };
}

function standingIconName(standing: MessageStanding): AppSymbolName {
  switch (standing) {
    case "person":
      return "person.fill.checkmark";
    case "agent":
      return "cpu";
    case "unsigned":
      return "person.crop.circle";
    case "bad_signature":
      return "exclamationmark.triangle";
  }
}

function standingAccessibilityLabel(
  display: MessageStandingDisplay,
  gt: ReturnType<typeof useGT>,
): string {
  switch (display.effectiveStanding) {
    case "person":
      return display.rosterKey?.person
        ? gt`Signed by ${{ name: display.rosterKey.person }}`
        : gt`Signed by a person`;
    case "agent":
      return gt`Sent by an agent`;
    case "unsigned":
      return gt`Not signed`;
    case "bad_signature":
      return gt`Bad signature`;
  }
}

function formatIsoTime(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) return iso;
  try {
    return DateTime.formatIntl(
      parsed.value,
      new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    );
  } catch {
    return iso;
  }
}

export function StandingMarkSymbol({
  standing,
  size = 13,
}: {
  readonly standing: MessageStanding;
  readonly size?: number;
}) {
  const tintColorClassName =
    standing === "person"
      ? "accent-accent"
      : standing === "bad_signature"
        ? "accent-danger"
        : standing === "agent"
          ? "accent-foreground-secondary"
          : "accent-foreground-muted";

  return (
    <SymbolView
      name={standingIconName(standing)}
      size={size}
      tintColorClassName={tintColorClassName}
    />
  );
}

export function ProofDetailsSheet({
  environmentId,
  display,
  createdAt,
  signature,
  clientSurface,
  creationSource,
  override,
  replaces,
  answersPreview,
  removedKey,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly display: MessageStandingDisplay;
  readonly createdAt?: string | undefined;
  readonly signature?: MessageSignature | undefined;
  readonly clientSurface?: ClientSurface | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly override?: ProofOverrideSummary | null | undefined;
  readonly replaces?: OverrideRecord | null | undefined;
  readonly answersPreview?: string | undefined;
  readonly removedKey?: Pick<RosterKey, "person" | "removedAt"> | null | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const openThreadLink = useOpenThreadLink(environmentId);

  const verdict = signature?.verdict;
  const problemReason =
    verdict?.is === "bad"
      ? m(signatureProblemMessage(verdict.why, removedKey ?? display.rosterKey, locale))
      : display.isUnknownKey
        ? gt`This key is not on this server’s roster.`
        : null;
  const unsignedOrigin =
    display.effectiveStanding === "unsigned"
      ? unsignedSourceMessage(clientSurface, creationSource)
      : null;
  const formattedFp = signature ? formatFingerprint(signature.fingerprint) : null;
  const isConfirm = signature?.statement.kind === "confirm";
  const sentTime = formatIsoTime(signature?.statement.sent ?? createdAt, locale);
  const signedTime =
    signature &&
    (isConfirm ||
      (signature.statement.sent && signature.statement.date !== signature.statement.sent))
      ? formatIsoTime(signature.statement.date, locale)
      : null;

  const signerGithub =
    display.effectiveStanding === "person" ? (display.rosterKey?.github ?? []) : [];
  const personName = display.rosterKey?.person ?? null;
  const title =
    display.effectiveStanding === "bad_signature"
      ? gt`Bad signature`
      : display.isUnknownKey
        ? gt`Signed by an unknown key`
        : display.effectiveStanding === "person"
          ? (personName ?? gt`Signed message`)
          : display.effectiveStanding === "agent"
            ? gt`Agent message`
            : gt`Not signed`;

  const openRef = (ref: MessageRef) => {
    onClose();
    openThreadLink(scopeThreadRef(ref.environmentId, ref.threadId), null, ref.messageId);
  };

  return (
    <Sheet title={title} onClose={onClose}>
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-3.5 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 16 }}
      >
        <View className="flex-row flex-wrap items-center gap-2">
          <StandingMarkSymbol standing={display.effectiveStanding} size={16} />
          <Text className="font-t3-semibold text-base text-foreground">{title}</Text>
          {display.keyRemovedLater ? (
            <View className="rounded-md bg-warning/15 px-2 py-0.5">
              <Text className="font-t3-medium text-xs text-warning">
                <T>Key removed</T>
              </Text>
            </View>
          ) : null}
          {override ? (
            <View className="rounded-md bg-warning/15 px-2 py-0.5">
              <Text className="font-t3-medium text-xs text-warning">
                {override.how === "replaced" ? <T>Replaced</T> : <T>Withdrawn</T>}
              </Text>
            </View>
          ) : null}
        </View>

        {signerGithub.length > 0 ? (
          <View className="flex-row flex-wrap gap-3">
            {signerGithub.map((handle) => (
              <Pressable
                key={handle}
                accessibilityRole="link"
                onPress={() =>
                  void Linking.openURL(`https://github.com/${encodeURIComponent(handle)}`)
                }
              >
                <Text className="text-sm text-accent underline">@{handle}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {problemReason ? (
          <View className="rounded-xl bg-danger/10 px-3 py-2.5">
            <Text className="text-sm text-danger">{problemReason}</Text>
          </View>
        ) : null}

        {unsignedOrigin ? (
          <Text className="text-sm text-foreground-secondary">{m(unsignedOrigin)}</Text>
        ) : null}

        {display.isUnknownKey ? (
          <Text className="text-xs text-foreground-secondary">
            <T>Add this person in Identity settings to recognize their key.</T>
          </Text>
        ) : null}

        {sentTime ? (
          <View className="gap-0.5">
            <Text className="text-xs text-foreground-muted">
              {signedTime ? <T>Sent</T> : <T>Time</T>}
            </Text>
            <Text className="text-sm tabular-nums text-foreground">{sentTime}</Text>
          </View>
        ) : null}

        {signedTime ? (
          <View className="gap-0.5">
            <Text className="text-xs text-foreground-muted">
              <T>Signed</T>
            </Text>
            <Text className="text-sm tabular-nums text-foreground">{signedTime}</Text>
          </View>
        ) : null}

        {formattedFp ? (
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">
              <T>Key fingerprint</T>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Copy key fingerprint`}
              onPress={() => copyTextWithHaptic(signature?.fingerprint ?? formattedFp)}
              className="flex-row items-center justify-between gap-2 rounded-xl border border-border px-3 py-2"
            >
              <Text className="flex-1 font-mono text-xs text-foreground">{formattedFp}</Text>
              <SymbolView
                name="doc.on.doc"
                size={14}
                tintColorClassName="accent-foreground-secondary"
              />
            </Pressable>
          </View>
        ) : null}

        {answersPreview ? (
          <View className="gap-0.5">
            <Text className="text-xs text-foreground-muted">
              <T>Answered</T>
            </Text>
            <Text className="text-sm text-foreground" numberOfLines={4}>
              {answersPreview}
            </Text>
          </View>
        ) : null}

        {override ? (
          <View className="gap-1.5 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5">
            <Text className="font-t3-medium text-xs text-warning">
              {override.how === "replaced" ? <T>Replaced</T> : <T>Withdrawn</T>}
            </Text>
            {override.reason ? (
              <Text className="text-sm text-foreground">
                <T>
                  Reason: <Var>{override.reason}</Var>
                </T>
              </Text>
            ) : null}
            {override.how === "replaced" && override.by ? (
              <Pressable accessibilityRole="link" onPress={() => openRef(override.by!)}>
                <Text className="font-t3-medium text-xs text-accent">
                  <T>Open replacement message</T>
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {replaces ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => openRef(replaces.target)}
            className="rounded-xl border border-border px-3 py-2"
          >
            <Text className="font-t3-medium text-xs text-accent">
              <T>Replaces an earlier message</T>
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

export function MessageStandingMark({
  environmentId,
  createdBy,
  editedByAgent,
  createdAt,
  signature,
  clientSurface,
  creationSource,
  roster,
  override,
  replaces,
  answersPreview,
}: {
  readonly environmentId: EnvironmentId;
  readonly createdBy: "user" | "agent";
  readonly editedByAgent?: boolean | undefined;
  readonly createdAt?: string | undefined;
  readonly signature?: MessageSignature | undefined;
  readonly clientSurface?: ClientSurface | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly roster: IdentityRosterSnapshot | null;
  readonly override?: OverrideRecord | null | undefined;
  readonly replaces?: OverrideRecord | null | undefined;
  readonly answersPreview?: string | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);

  const display = resolveMessageStandingDisplay({
    message: { createdBy, signature, editedByAgent },
    roster,
    override,
    replaces,
  });

  if (!display.visible) return null;

  const accessibilityLabel = standingAccessibilityLabel(display, gt);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        hitSlop={6}
        onPress={() => setOpen(true)}
        className="flex-row items-center gap-1 rounded-md px-1 py-0.5"
      >
        <StandingMarkSymbol standing={display.effectiveStanding} size={13} />
        {display.effectiveStanding === "bad_signature" ? (
          <Text className="font-t3-bold text-xs text-danger">
            <T>Bad signature</T>
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <ProofDetailsSheet
          environmentId={environmentId}
          display={display}
          createdAt={createdAt}
          signature={signature}
          clientSurface={clientSurface}
          creationSource={creationSource}
          override={overrideRecordSummary(display.override)}
          replaces={display.replaces}
          answersPreview={answersPreview}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
