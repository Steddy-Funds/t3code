import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { prepareBackSigning } from "@t3tools/client-runtime/back-signing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatFingerprint,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  unsignedSourceMessage,
  validateConfirmPayload,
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
  ProjectId,
  RosterKey,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useContext, useEffect, useState } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  confirmMobileMessage,
  trustedMobileSigningKey,
  type MobileBackSignTarget,
} from "../../identity/backSigning";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../state/query";
import { identityEnvironment } from "../../state/server";
import {
  environmentRosterAtom,
  useEnvironmentRoster,
  useMobileSigningKeysState,
  useOffersSignedMessages,
} from "../../state/signedMessages";
import { environmentThreads, environmentThreadShells, threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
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

function MessageConfirmation({
  target,
  onFinish,
}: {
  readonly target: MobileBackSignTarget;
  readonly onFinish: () => void;
}) {
  const { environmentId, threadId, messageId } = target;
  const gt = useGT();
  const offers = useOffersSignedMessages(environmentId);
  const canRead = useAtomValue(identityEnvironment.getConfirmPayload.permissionAtom(environmentId));
  const canOperate = useAtomValue(identityEnvironment.confirmMessage.permissionAtom(environmentId));
  const roster = useEnvironmentRoster(environmentId);
  const state = useMobileSigningKeysState();
  const outbox = useThreadOutboxMessages();
  const workspace = useAtomValue(
    environmentThreadShells.threadWorkspaceAtom(scopeThreadRef(environmentId, threadId)),
  );
  const family = useEnvironmentQuery(
    workspace ? null : threadFamilies.familyAtom(environmentId, threadId),
  );
  const projectId =
    workspace?.projectId ??
    family.data?.threads.find((thread) => thread.id === threadId)?.projectId;
  const pending = outbox[scopedThreadKey(environmentId, threadId)]?.some(
    (item) => item.messageId === messageId,
  );
  const key = projectId && trustedMobileSigningKey(state, roster, { environmentId, projectId });
  if (!offers || !canRead || !canOperate || pending) return null;
  if (!projectId)
    return family.isPending ? null : (
      <View className="gap-2 rounded-xl bg-danger/10 px-3 py-2.5">
        <Text className="text-sm text-danger">{gt`Could not find this message’s project.`}</Text>
        <Button label={gt`Refresh`} size="compact" onPress={family.refresh} />
      </View>
    );
  if (!key) return null;
  return (
    <ConfirmationPreview
      key={JSON.stringify([environmentId, threadId, messageId, projectId, key.fingerprint])}
      target={target}
      projectId={projectId}
      fingerprint={key.fingerprint}
      github={key.github}
      onFinish={onFinish}
    />
  );
}

function ConfirmationPreview({
  target,
  projectId,
  fingerprint,
  github,
  onFinish,
}: {
  readonly target: MobileBackSignTarget;
  readonly projectId: ProjectId;
  readonly fingerprint: string;
  readonly github: string;
  readonly onFinish: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const getConfirmPayload = useAtomCommand(identityEnvironment.getConfirmPayload, {
    reportFailure: false,
  });
  const confirmMessage = useAtomCommand(identityEnvironment.confirmMessage, {
    reportFailure: false,
  });
  const [review, setReview] = useState<Awaited<ReturnType<typeof prepareBackSigning>> | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const { environmentId, threadId, messageId, text, sentAt, attachmentCount } = target;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The open sheet requests the host's stored file hashes and cancels the read when dismissed.
  useEffect(() => {
    const controller = new AbortController();
    void prepareBackSigning(
      {
        environmentId,
        threadId,
        messageId,
        text,
        sentAt,
        attachmentCount,
        getConfirmPayload: (args) =>
          runAtomCommand(registry, identityEnvironment.getConfirmPayload, args, {
            signal: controller.signal,
            reportFailure: false,
          }),
      },
      m,
    ).then((result) => {
      if (!controller.signal.aborted) setReview(result);
    });
    return () => controller.abort();
  }, [registry, environmentId, threadId, messageId, text, sentAt, attachmentCount, m]);

  if (!review)
    return (
      <Text className="text-sm text-foreground-muted">
        <T>Loading message…</T>
      </Text>
    );
  const error =
    failure ??
    (!review.ok
      ? review.message
      : !validateConfirmPayload(target, review.payload).ok
        ? gt`This message changed.`
        : null);
  if (error || !review.ok)
    return (
      <View className="gap-2 rounded-xl bg-danger/10 px-3 py-2.5">
        <Text className="text-sm text-danger">{error}</Text>
        <Button
          label={gt`Refresh`}
          size="compact"
          onPress={() => {
            registry.refresh(environmentThreads.stateAtom(environmentId, threadId));
            onFinish();
          }}
        />
      </View>
    );
  const preview = review.payload;
  const sign = async () => {
    if (signing) return;
    setSigning(true);
    const result = await confirmMobileMessage(
      {
        ...target,
        projectId,
        fingerprint,
        preview,
        getConfirmPayload,
        confirmMessage,
        readRoster: (id) => registry.get(environmentRosterAtom(id)),
      },
      m,
    );
    setSigning(false);
    if (result.ok) {
      onFinish();
      return;
    }
    setFailure(
      result.reason === "stale" || result.reason === "ineligible"
        ? gt`This message changed or can no longer be signed.`
        : result.message,
    );
  };
  return (
    <View className="gap-3">
      {preview.files.map((file) => (
        <View key={`${file.sha256}:${file.name}`} className="gap-1">
          <Text className="font-t3-medium text-sm">{file.name}</Text>
          <Text selectable className="font-mono text-xs text-foreground-secondary">
            {gt`SHA-256 ${{ hash: file.sha256 }}`}
          </Text>
        </View>
      ))}
      <Text className="text-sm text-foreground-secondary">{gt`Sign as @${{ github }}`}</Text>
      <Button
        label={gt`Sign this`}
        tone="primary"
        fullWidth
        loading={signing}
        onPress={() => void sign()}
      />
    </View>
  );
}

export function ProofDetailsSheet({
  backSignTarget,
  onRefresh,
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
  readonly backSignTarget?: MobileBackSignTarget | undefined;
  readonly onRefresh?: () => void;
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

        {backSignTarget && !signature && display.effectiveStanding === "unsigned" ? (
          <>
            {backSignTarget.text ? (
              <Text selectable className="text-base">
                {backSignTarget.text}
              </Text>
            ) : null}
            <MessageConfirmation
              target={backSignTarget}
              onFinish={() => {
                onRefresh?.();
                onClose();
              }}
            />
          </>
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
  backSignTarget,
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
  readonly backSignTarget?: MobileBackSignTarget | undefined;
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
          backSignTarget={backSignTarget}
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
