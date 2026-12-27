import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { prepareBackSigning } from "@t3tools/client-runtime/back-signing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  findOverrideForMessage,
  formatFingerprint,
  resolveQuoteProofDisplay,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  unsignedSourceMessage,
  validateConfirmPayload,
  type MessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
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
import { type ComponentProps, useContext, useEffect, useRef, useState } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  confirmMobileMessage,
  isTrustedPersonKey,
  needsSigningProject,
  trustedMobileSigningKey,
  type MobileBackSignTarget,
} from "../../identity/backSigning";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../state/query";
import { identityEnvironment } from "../../state/server";
import {
  environmentRosterAtom,
  useEnvironmentOverrides,
  useEnvironmentRoster,
  useMobileSigningKeysLoadState,
  useOffersSignedMessages,
} from "../../state/signedMessages";
import {
  environmentThreads,
  environmentThreadShells,
  threadFamilies,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { Sheet } from "../../components/ui/Sheet";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { firedScreenshotsLeftOut } from "../fire-and-forget/firedMessage";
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

interface ConfirmationProps {
  readonly target: MobileBackSignTarget;
  readonly onFinish: () => void;
  readonly signing: boolean;
  readonly setSigning: (signing: boolean) => void;
}

function MessageConfirmation(props: ConfirmationProps) {
  const registry = useContext(RegistryContext);
  const { target } = props;
  const { environmentId, threadId, messageId } = target;
  const gt = useGT();
  const offers = useOffersSignedMessages(environmentId);
  const canRead = useAtomValue(identityEnvironment.getConfirmPayload.permissionAtom(environmentId));
  const canOperate = useAtomValue(identityEnvironment.confirmMessage.permissionAtom(environmentId));
  const roster = useEnvironmentRoster(environmentId);
  const keys = useMobileSigningKeysLoadState();
  const outbox = useThreadOutboxMessages();
  const workspace = useAtomValue(
    environmentThreadShells.threadWorkspaceAtom(scopeThreadRef(environmentId, threadId)),
  );
  const needsProject = !workspace && keys.state && needsSigningProject(keys.state, environmentId);
  const detail = useEnvironmentThread(
    needsProject ? environmentId : null,
    needsProject ? threadId : null,
  );
  const loadedProject = Option.getOrNull(detail.data)?.thread.projectId;
  const family = useEnvironmentQuery(
    needsProject && !loadedProject ? threadFamilies.familyAtom(environmentId, threadId) : null,
  );
  const projectId =
    workspace?.projectId ??
    loadedProject ??
    family.data?.threads.find((thread) => thread.id === threadId)?.projectId;
  const pending = outbox[scopedThreadKey(environmentId, threadId)]?.some(
    (item) => item.messageId === messageId,
  );
  if (!offers || !canRead || !canOperate || pending || keys.status === "loading" || !roster)
    return null;
  const key = trustedMobileSigningKey(keys.state, roster, { environmentId, projectId });
  const missingProject =
    needsProject &&
    !projectId &&
    keys.state.supported &&
    keys.state.keys.some((candidate) => isTrustedPersonKey(candidate, roster));
  if (missingProject)
    return family.isPending ? null : (
      <View className="gap-2 rounded-xl bg-danger/10 px-3 py-2.5">
        <Text className="text-sm text-danger">{gt`Could not find this message’s project.`}</Text>
        <Button
          label={gt`Refresh`}
          size="compact"
          onPress={() => threadFamilies.refresh(registry, environmentId, threadId)}
        />
      </View>
    );
  if (!key)
    return (
      <View className="rounded-xl bg-warning/10 px-3 py-2.5">
        <Text className="text-sm text-foreground">
          {keys.status === "error"
            ? gt`Couldn’t load signing keys. Check Settings → Identity.`
            : gt`This device has no signing key trusted by this machine. Manage keys in Settings → Identity.`}
        </Text>
      </View>
    );
  return (
    <ConfirmationPreview
      key={JSON.stringify([environmentId, threadId, messageId, projectId, key.fingerprint])}
      {...props}
      projectId={projectId}
      fingerprint={key.fingerprint}
      github={key.github}
    />
  );
}

function ConfirmationPreview({
  target,
  projectId,
  fingerprint,
  github,
  onFinish,
  signing,
  setSigning,
}: ConfirmationProps & {
  readonly projectId: ProjectId | undefined;
  readonly fingerprint: string;
  readonly github: string;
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
  const [failure, setFailure] = useState<Extract<
    Awaited<ReturnType<typeof confirmMobileMessage>>,
    { ok: false }
  > | null>(null);
  const request = useRef<AbortController | null>(null);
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
    return () => {
      controller.abort();
      if (request.current) {
        request.current.abort();
        request.current = null;
        setSigning(false);
      }
    };
  }, [registry, environmentId, threadId, messageId, text, sentAt, attachmentCount, m, setSigning]);

  if (!review)
    return (
      <Text className="text-sm text-foreground-muted">
        <T>Loading message…</T>
      </Text>
    );
  const error = !review.ok
    ? review.message
    : !validateConfirmPayload(target, review.payload).ok
      ? gt`This message changed.`
      : failure?.reason === "stale" || failure?.reason === "ineligible"
        ? gt`This message changed or can no longer be signed.`
        : failure?.reason !== "sign"
          ? failure?.message
          : null;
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
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setFailure(null);
    setSigning(true);
    const result = await confirmMobileMessage(
      {
        ...target,
        projectId,
        fingerprint,
        preview,
        signal,
        getConfirmPayload: (args) => getConfirmPayload(args, { signal }),
        confirmMessage: (args) => confirmMessage(args, { signal }),
        readRoster: (id) => registry.get(environmentRosterAtom(id)),
      },
      m,
    );
    if (signal.aborted) return;
    request.current = null;
    setSigning(false);
    if (result.ok) {
      onFinish();
      return;
    }
    setFailure(result);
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
      {failure?.reason === "sign" ? (
        <View className="rounded-xl bg-danger/10 px-3 py-2.5">
          <Text className="text-sm text-danger">{failure.message}</Text>
        </View>
      ) : null}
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
  const [signing, setSigning] = useState(false);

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
    <Sheet title={title} onClose={onClose} dismissDisabled={signing}>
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
              signing={signing}
              setSigning={setSigning}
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

function FeedProofDetailsSheet(props: ComponentProps<typeof ProofDetailsSheet>) {
  const target = props.backSignTarget;
  const detail = useEnvironmentThread(target?.environmentId ?? null, target?.threadId ?? null);
  const record =
    target &&
    Option.getOrNull(detail.data)?.messages.find(
      (message) => message.threadId === target.threadId && message.id === target.messageId,
    );
  if (!target || !record) return <ProofDetailsSheet {...props} />;
  const sentAt = DateTime.formatIso(record.createdAt);
  return <ProofDetailsSheet {...props} createdAt={sentAt} backSignTarget={{ ...target, sentAt }} />;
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
  const display = resolveMessageStandingDisplay({
    message: { createdBy, signature, editedByAgent },
    roster,
    override,
    replaces,
  });

  return (
    <ProofMark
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
    />
  );
}

type FiredMessage = NonNullable<ReturnType<typeof resolveUserMessagePresentation>["fired"]>;

export function FiredMessageDetails({
  environmentId,
  viaEnvironmentId = environmentId,
  fired,
  pictureCount = 0,
}: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly fired: FiredMessage;
  readonly pictureCount?: number | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { quote } = fired;
  const roster = useEnvironmentRoster(environmentId);
  const overrides = useEnvironmentOverrides(quote.source.environmentId);
  const liveOverride = overrides ? findOverrideForMessage(overrides.overrides, quote.source) : null;
  const effectiveOverride = quote.overridden ?? overrideRecordSummary(liveOverride);
  const { display, removedKey } = resolveQuoteProofDisplay(quote, roster, { liveOverride });
  const openReplacement = useOpenThreadLink(viaEnvironmentId);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Fire and forget`}
        hitSlop={6}
        className="min-h-7 shrink flex-row items-center gap-1 rounded-md px-1 active:opacity-60"
        onPress={() => setOpen(true)}
      >
        <SymbolView
          name={{ ios: "paperplane", android: "bolt" }}
          size={12}
          tintColorClassName="accent-foreground-secondary"
        />
        <Text className="shrink font-t3-medium text-xs text-foreground-secondary">
          <T>Fire and forget</T>
        </Text>
      </Pressable>
      {open ? (
        <FiredDetailsSheet
          environmentId={environmentId}
          viaEnvironmentId={viaEnvironmentId}
          fired={fired}
          pictureCount={pictureCount}
          display={display}
          onClose={() => setOpen(false)}
        />
      ) : null}
      {effectiveOverride ? (
        <Text className="font-t3-medium text-xs text-warning">
          {effectiveOverride.how === "replaced" ? <T>Replaced</T> : <T>Withdrawn</T>}
        </Text>
      ) : null}
      <ProofMark
        environmentId={viaEnvironmentId}
        display={display}
        createdAt={quote.sentAt}
        signature={quote.signature}
        override={effectiveOverride}
        removedKey={removedKey}
      />
      {effectiveOverride?.how === "replaced" && effectiveOverride.by ? (
        <Pressable
          accessibilityRole="link"
          hitSlop={6}
          onPress={() =>
            openReplacement(
              scopeThreadRef(effectiveOverride.by!.environmentId, effectiveOverride.by!.threadId),
              null,
              effectiveOverride.by!.messageId,
            )
          }
        >
          <Text className="font-t3-medium text-xs text-accent">
            <T>See replacement</T>
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}

function FiredDetailsSheet({
  environmentId,
  viaEnvironmentId,
  fired,
  pictureCount,
  display,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId: EnvironmentId;
  readonly fired: FiredMessage;
  readonly pictureCount: number;
  readonly display: MessageStandingDisplay;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const openThreadLink = useOpenThreadLink(
    viaEnvironmentId,
    fired.from.environmentId !== viaEnvironmentId ? [fired.from.environmentId] : [],
  );
  const savedLabels = useSavedEnvironmentLabels();
  const via = fired.from.environmentId !== viaEnvironmentId ? viaEnvironmentId : null;
  const linkedLabels = useLinkedEnvironments(via, via ? [fired.from.environmentId] : []);
  const machine =
    savedLabels.get(fired.from.environmentId) ??
    linkedLabels.get(fired.from.environmentId) ??
    (fired.from.environmentId === environmentId ? savedLabels.get(environmentId) : undefined);
  const time = formatIsoTime(fired.firedAt, locale) ?? fired.firedAt;
  const { quote, from } = fired;
  const { leftOut, total } = firedScreenshotsLeftOut(fired, pictureCount);
  const person = display.rosterKey?.person ?? quote.signer?.person;
  const signed =
    display.effectiveStanding === "bad_signature"
      ? gt`Bad signature`
      : display.isUnknownKey
        ? gt`Unknown key`
        : display.effectiveStanding === "person"
          ? (person ?? gt`Signed message`)
          : quote.signature
            ? gt`Not checked`
            : gt`Unsigned`;

  return (
    <Sheet title={gt`Fire and forget`} onClose={onClose}>
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-3.5 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 16 }}
      >
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">
            <T>Fired</T>
          </Text>
          <Text className="text-sm tabular-nums text-foreground">
            {machine ? gt`${{ time }} on ${{ machine }}` : time}
          </Text>
        </View>
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">
            <T>Passed on by</T>
          </Text>
          <Text className="text-sm text-foreground">{from.title || gt`Untitled thread`}</Text>
        </View>
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">
            <T>Signed</T>
          </Text>
          <Text className="text-sm text-foreground">{signed}</Text>
        </View>
        {fired.note ? (
          <View className="gap-1 border-t border-border pt-3">
            <Text className="text-xs text-foreground-muted">
              <T>Agent’s note</T>
            </Text>
            <Text selectable className="text-sm text-foreground">
              {fired.note}
            </Text>
          </View>
        ) : null}
        {leftOut > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              onClose();
              openThreadLink(
                scopeThreadRef(from.environmentId, from.threadId),
                from.title || null,
                quote.source.messageId,
              );
            }}
            className="flex-row items-center justify-between gap-2 rounded-xl border border-border px-3 py-2.5 active:opacity-70"
          >
            <Text className="min-w-0 flex-1 font-t3-medium text-sm text-accent">
              {gt`Screenshots: ${{ leftOut }} of ${{ total }} left out`}
            </Text>
            <SymbolView name="arrow.up.right" size={14} tintColorClassName="accent-accent" />
          </Pressable>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

function ProofMark(proof: Omit<ComponentProps<typeof ProofDetailsSheet>, "onClose">) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { display } = proof;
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
      {open ? <FeedProofDetailsSheet {...proof} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
