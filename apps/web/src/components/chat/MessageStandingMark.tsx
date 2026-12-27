import {
  formatFingerprint,
  formatShortFingerprint,
  isOwnDesktopKey,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  unsignedSourceMessage,
  type MessageStandingDisplay,
  signedBodyText,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  ClientSurface,
  DesktopLocalCheckResult,
  EnvironmentId,
  IdentityRosterSnapshot,
  MessageAuthorActor,
  MessageRef,
  MessageSignature,
  MessageStanding,
  OrchestrationV2CreationSource,
  OverrideRecord,
  RosterKey,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  HelpCircleIcon,
  LaptopIcon,
  PlusIcon,
  RotateCwIcon,
  ServerIcon,
  TriangleAlertIcon,
  UserRoundCheckIcon,
  UserRoundIcon,
} from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useIsClientHostEnvironment } from "~/state/clientHostEnvironment";
import { useEnvironment, useEnvironmentMachines } from "~/state/environments";
import {
  isMacDesktopSigningAvailable,
  navigateToIdentitySettings,
  runLocalMessageCheck,
  useDesktopSigningKeys,
} from "~/state/signedMessages";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "~/timestampFormat";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

export function StandingMarkIcon({
  standing,
  size = "sm",
}: {
  readonly standing: MessageStanding;
  readonly size?: "xs" | "sm";
}) {
  const sizeClass = size === "xs" ? "size-3" : "size-3.5";
  switch (standing) {
    case "person":
      return <UserRoundCheckIcon aria-hidden="true" className={cn(sizeClass, "shrink-0")} />;
    case "agent":
      return <BotIcon aria-hidden="true" className={cn(sizeClass, "shrink-0")} />;
    case "unsigned":
      return <UserRoundIcon aria-hidden="true" className={cn(sizeClass, "shrink-0 opacity-50")} />;
    case "bad_signature":
      return (
        <TriangleAlertIcon
          aria-hidden="true"
          className={cn(sizeClass, "shrink-0 text-warning-foreground")}
        />
      );
  }
}

type DeviceCheckState = "ok" | "bad" | "unknown";

function DeviceVerdictGlyph({
  device,
  state,
  label,
}: {
  readonly device: "server" | "laptop";
  readonly state: DeviceCheckState;
  readonly label: string;
}) {
  const DeviceIcon = device === "laptop" ? LaptopIcon : ServerIcon;
  const badgeIcon =
    state === "ok" ? (
      <CheckIcon aria-hidden="true" className="size-2.5 text-success-foreground" />
    ) : state === "bad" ? (
      <TriangleAlertIcon aria-hidden="true" className="size-2.5 text-warning-foreground" />
    ) : (
      <HelpCircleIcon aria-hidden="true" className="size-2.5 text-muted-foreground" />
    );
  return (
    <SharedTooltipTrigger
      render={
        <span
          className="relative inline-flex items-center justify-center text-muted-foreground"
          aria-label={label}
        />
      }
      label={label}
    >
      <DeviceIcon aria-hidden="true" className="size-4" />
      <span className="absolute -right-1 -bottom-1 flex size-3 items-center justify-center rounded-full bg-background ring-1 ring-border">
        {badgeIcon}
      </span>
    </SharedTooltipTrigger>
  );
}

function FingerprintRow({ fingerprint }: { readonly fingerprint: string }) {
  const gt = useGT();
  const fullFormatted = formatFingerprint(fingerprint);
  const shortFormatted = formatShortFingerprint(fingerprint);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({ timeout: 1500 });
  return (
    <span className="flex w-full min-w-0 items-center gap-1.5">
      <SharedTooltipTrigger
        render={
          <code className="min-w-0 flex-1 truncate whitespace-nowrap font-mono text-2xs leading-snug text-foreground" />
        }
        label={fullFormatted}
      >
        {shortFormatted}
      </SharedTooltipTrigger>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost-muted"
        className="shrink-0"
        aria-label={isCopied ? gt`Copied fingerprint` : gt`Copy fingerprint`}
        onClick={() => copyToClipboard(fullFormatted)}
      >
        {isCopied ? <CheckIcon className="size-3 text-primary" /> : <CopyIcon className="size-3" />}
      </Button>
    </span>
  );
}

function resolveHostDeviceKind(
  environmentId: EnvironmentId,
  machineKind: string | undefined,
  environmentIsLocal: boolean,
): "server" | "laptop" {
  if (machineKind === "laptop" || machineKind === "desktop") return "laptop";
  if (environmentIsLocal && isMacDesktopSigningAvailable()) return "laptop";
  return "server";
}

function isSignedLater(createdAt: string | undefined, signedAt: string | undefined): boolean {
  if (!createdAt || !signedAt) return false;
  const createdMs = Date.parse(createdAt);
  const signedMs = Date.parse(signedAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(signedMs)) return false;
  return signedMs - createdMs > 60_000;
}

export function ProofDetailsContent({
  display,
  environmentId,
  messageRef,
  text,
  createdAt,
  signature,
  clientSurface,
  creationSource,
  timestampFormat,
  answersPreview,
  removedKey,
  onSignMessage,
  onOpenMessageRef,
}: {
  readonly display: MessageStandingDisplay;
  readonly environmentId: EnvironmentId;
  readonly messageRef: MessageRef | null;
  readonly text: string;
  readonly createdAt?: string | undefined;
  readonly signature?: MessageSignature | undefined;
  readonly clientSurface?: ClientSurface | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly answersPreview?: string | undefined;
  readonly removedKey?: Pick<RosterKey, "person" | "removedAt"> | null | undefined;
  readonly onSignMessage?: (() => void) | undefined;
  readonly onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const environment = useEnvironment(environmentId);
  const machines = useEnvironmentMachines();
  const isClientHost = useIsClientHostEnvironment(environmentId);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const hostLabel = environment?.label ?? gt`Server`;
  const hostDevice = resolveHostDeviceKind(
    environmentId,
    machines.get(environmentId),
    isClientHost,
  );
  const canCheckOnMac =
    signature !== undefined && messageRef !== null && isMacDesktopSigningAvailable();

  const handleCheckOnMac = () => {
    if (!signature || !messageRef || checking) return;
    setChecking(true);
    setCheckError(null);
    void runLocalMessageCheck({
      ref: messageRef,
      statement: signature.statement,
      text: signedBodyText(text, signature),
      armored: signature.armored,
    }).then(
      () => {
        setChecking(false);
      },
      (error: unknown) => {
        setChecking(false);
        setCheckError(error instanceof Error ? error.message : gt`Could not check on this Mac.`);
      },
    );
  };

  const serverVerdictState: DeviceCheckState =
    signature?.verdict.is === "valid" ? "ok" : signature?.verdict.is === "bad" ? "bad" : "unknown";
  const macVerdictState: DeviceCheckState =
    display.localCheck?.verdict.is === "valid"
      ? "ok"
      : display.localCheck?.verdict.is === "bad"
        ? "bad"
        : "unknown";

  const claimedHandles =
    signature?.statement.signers
      .map((entry) => entry.replace(/^github:/, ""))
      .filter((entry) => entry.length > 0 && !entry.includes(":")) ?? [];
  const personName = display.rosterKey?.person ?? display.localCheck?.signerName ?? undefined;
  const githubHandles: ReadonlyArray<string> =
    display.rosterKey?.github ?? display.localCheck?.signerGithub ?? [];

  const heading =
    display.effectiveStanding === "bad_signature"
      ? gt`Bad signature`
      : display.isUnknownKey
        ? gt`Signed by an unknown key`
        : display.effectiveStanding === "person"
          ? (personName ?? gt`Signed`)
          : display.effectiveStanding === "agent"
            ? gt`Agent`
            : gt`Unsigned`;

  const signedAt = signature?.statement.date;
  const sentAt = signature?.statement.sent ?? createdAt;
  const signedLater = isSignedLater(sentAt, signedAt);
  const serverProblem =
    signature?.verdict.is === "bad"
      ? m(signatureProblemMessage(signature.verdict.why, removedKey ?? display.rosterKey, locale))
      : null;
  const macProblem =
    display.localCheck?.verdict.is === "bad"
      ? m(signatureProblemMessage(display.localCheck.verdict.why, null, locale))
      : null;

  const localPerson = display.localCheck?.signerName ?? undefined;

  const showTwoDeviceIcons = display.localCheck !== null && signature !== undefined;
  const showMismatchRows =
    display.macComparison === "mac_disagrees_bad" ||
    display.macComparison === "server_disagrees_bad" ||
    display.macComparison === "server_unknown_mac_bad" ||
    display.macComparison === "server_unknown_mac_valid" ||
    display.macComparison === "both_unknown";

  const serverComparisonText =
    signature?.verdict.is === "valid"
      ? display.rosterKey?.person
        ? gt`Signed by ${{ name: display.rosterKey.person }}`
        : gt`Valid signature`
      : signature?.verdict.is === "bad"
        ? (serverProblem ?? gt`Bad signature`)
        : gt`Doesn’t know this key`;

  const macComparisonText =
    display.localCheck?.verdict.is === "valid"
      ? localPerson
        ? gt`Signed by ${{ name: localPerson }}`
        : gt`Valid signature`
      : display.localCheck?.verdict.is === "bad"
        ? (macProblem ?? gt`Bad signature`)
        : gt`Doesn’t know this key`;

  return (
    <div className="w-full min-w-0 space-y-3 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <StandingMarkIcon standing={display.effectiveStanding} size="sm" />
        <span className="truncate font-semibold text-sm text-foreground">{heading}</span>
        {showTwoDeviceIcons ? (
          <span className="ms-auto flex shrink-0 items-center gap-2.5">
            <DeviceVerdictGlyph device={hostDevice} state={serverVerdictState} label={hostLabel} />
            <DeviceVerdictGlyph device="laptop" state={macVerdictState} label={gt`This Mac`} />
          </span>
        ) : display.keyRemovedLater && display.rosterKey?.removedAt ? (
          <span className="ms-auto shrink-0">
            <Badge variant="outline" size="sm">
              <T>
                Key removed{" "}
                <Var>
                  {formatDayAwareTimestamp(
                    display.rosterKey.removedAt,
                    timestampFormat,
                    undefined,
                    undefined,
                    m,
                  )}
                </Var>
              </T>
            </Badge>
          </span>
        ) : null}
      </div>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        {showMismatchRows ? (
          <>
            <dt className="text-muted-foreground">{hostLabel}</dt>
            <dd className="min-w-0 text-foreground">{serverComparisonText}</dd>
            <dt className="text-muted-foreground">
              <T>This Mac</T>
            </dt>
            <dd className="min-w-0 text-foreground">{macComparisonText}</dd>
            {signature?.fingerprint ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Key</T>
                </dt>
                <dd className="min-w-0">
                  <FingerprintRow fingerprint={signature.fingerprint} />
                </dd>
              </>
            ) : null}
          </>
        ) : display.effectiveStanding === "bad_signature" && signature ? (
          <>
            {signature.verdict.is === "bad" &&
            signature.verdict.why !== "key_removed" &&
            claimedHandles.length > 0 ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Claims</T>
                </dt>
                <dd className="min-w-0 break-words text-foreground">{claimedHandles.join(", ")}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">
              <T>Problem</T>
            </dt>
            <dd className="min-w-0 break-words text-foreground">
              {serverProblem ?? gt`Signature verification failed.`}
            </dd>
            {signature.fingerprint ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Key</T>
                </dt>
                <dd className="min-w-0">
                  <FingerprintRow fingerprint={signature.fingerprint} />
                </dd>
              </>
            ) : null}
          </>
        ) : display.isUnknownKey && signature ? (
          <>
            <dt className="text-muted-foreground">
              <T>Signed</T>
            </dt>
            <dd className="min-w-0 text-foreground tabular-nums">
              {signedAt ? formatChatTimestampTooltip(signedAt, timestampFormat, m) : null}
            </dd>
            {signature.fingerprint ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Key</T>
                </dt>
                <dd className="min-w-0">
                  <FingerprintRow fingerprint={signature.fingerprint} />
                </dd>
              </>
            ) : null}
          </>
        ) : signature ? (
          <>
            {githubHandles.length > 0 ? (
              <>
                <dt className="text-muted-foreground">
                  <T>GitHub</T>
                </dt>
                <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  {githubHandles.map((handle) => (
                    <a
                      key={handle}
                      href={`https://github.com/${encodeURIComponent(handle)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-foreground hover:underline"
                    >
                      <span>{handle}</span>
                      <ExternalLinkIcon
                        aria-hidden="true"
                        className="size-3 shrink-0 text-muted-foreground"
                      />
                    </a>
                  ))}
                </dd>
              </>
            ) : null}
            {(signedLater || signature.statement.kind === "confirm") && sentAt ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Sent</T>
                </dt>
                <dd className="min-w-0 text-foreground tabular-nums">
                  {formatChatTimestampTooltip(sentAt, timestampFormat, m)}
                </dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">
              <T>Signed</T>
            </dt>
            <dd className="min-w-0 text-foreground tabular-nums">
              {signedAt ? formatChatTimestampTooltip(signedAt, timestampFormat, m) : null}
            </dd>
            {display.override?.how === "withdrawn" ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Withdrawn</T>
                </dt>
                <dd className="min-w-0 text-foreground tabular-nums">
                  {formatChatTimestampTooltip(display.override.at, timestampFormat, m)}
                </dd>
                {display.override.text.trim().length > 0 ? (
                  <>
                    <dt className="text-muted-foreground">
                      <T>Reason</T>
                    </dt>
                    <dd className="min-w-0 text-foreground">{display.override.text}</dd>
                  </>
                ) : null}
              </>
            ) : null}
            {display.override?.how === "replaced" ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Replaced</T>
                </dt>
                <dd className="min-w-0 text-foreground">
                  {onOpenMessageRef ? (
                    <button
                      type="button"
                      className="inline-flex cursor-pointer items-center gap-1 text-foreground hover:underline"
                      onClick={() => onOpenMessageRef(display.override!.by)}
                    >
                      <T>View replacement</T>
                      <ExternalLinkIcon
                        aria-hidden="true"
                        className="size-3 text-muted-foreground"
                      />
                    </button>
                  ) : (
                    formatChatTimestampTooltip(display.override.at, timestampFormat, m)
                  )}
                </dd>
              </>
            ) : null}
            {display.replaces ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Replaces</T>
                </dt>
                <dd className="min-w-0 text-foreground">
                  {onOpenMessageRef ? (
                    <button
                      type="button"
                      className="inline-flex cursor-pointer items-center gap-1 text-foreground hover:underline"
                      onClick={() => onOpenMessageRef(display.replaces!.target)}
                    >
                      <T>Replaces an earlier message</T>
                      <ExternalLinkIcon
                        aria-hidden="true"
                        className="size-3 text-muted-foreground"
                      />
                    </button>
                  ) : (
                    <T>Replaces an earlier message</T>
                  )}
                </dd>
              </>
            ) : null}
            {signature.fingerprint ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Key</T>
                </dt>
                <dd className="min-w-0">
                  <FingerprintRow fingerprint={signature.fingerprint} />
                </dd>
              </>
            ) : null}
            {answersPreview ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Answers</T>
                </dt>
                <dd className="min-w-0 truncate text-foreground">“{answersPreview}”</dd>
              </>
            ) : null}
            {display.macComparison === "mac_unknown_key" ? (
              <>
                <dt className="text-muted-foreground">
                  <T>This Mac</T>
                </dt>
                <dd className="min-w-0 text-foreground">
                  <T>Doesn’t know this key</T>
                </dd>
              </>
            ) : null}
          </>
        ) : (
          <>
            <dt className="text-muted-foreground">
              <T>Sent from</T>
            </dt>
            <dd className="min-w-0 text-foreground">
              {m(unsignedSourceMessage(clientSurface, creationSource))}
            </dd>
            {createdAt ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Sent</T>
                </dt>
                <dd className="min-w-0 text-foreground tabular-nums">
                  {formatChatTimestampTooltip(createdAt, timestampFormat, m)}
                </dd>
              </>
            ) : null}
          </>
        )}
      </dl>

      {checkError ? <p className="text-destructive text-xs">{checkError}</p> : null}

      {canCheckOnMac ||
      display.isUnknownKey ||
      (!signature &&
        display.effectiveStanding !== "agent" &&
        onSignMessage &&
        isMacDesktopSigningAvailable()) ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {canCheckOnMac && display.macComparison !== "matches" ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={checking}
              onClick={handleCheckOnMac}
            >
              {checking ? (
                <Spinner size="sm" />
              ) : display.localCheck ? (
                <RotateCwIcon />
              ) : (
                <LaptopIcon />
              )}
              {display.localCheck ? <T>Check again</T> : <T>Check on this Mac</T>}
            </Button>
          ) : null}
          {display.isUnknownKey ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => navigateToIdentitySettings(navigate)}
            >
              <PlusIcon />
              <T>Add person</T>
            </Button>
          ) : null}
          {!signature &&
          display.effectiveStanding !== "agent" &&
          onSignMessage &&
          isMacDesktopSigningAvailable() ? (
            <Button type="button" size="xs" variant="outline" onClick={onSignMessage}>
              <UserRoundCheckIcon />
              <T>Sign this</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function MessageStandingMark({
  environmentId,
  messageRef,
  createdBy,
  editedByAgent,
  text,
  createdAt,
  signature,
  clientSurface,
  creationSource,
  roster,
  localCheck,
  override,
  replaces,
  timestampFormat,
  answersPreview,
  onSignMessage,
  onOpenMessageRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly messageRef: MessageRef | null;
  readonly createdBy: MessageAuthorActor;
  readonly editedByAgent?: boolean | undefined;
  readonly text: string;
  readonly createdAt: string;
  readonly signature?: MessageSignature | undefined;
  readonly clientSurface?: ClientSurface | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly roster: IdentityRosterSnapshot | null;
  readonly localCheck?: DesktopLocalCheckResult | null | undefined;
  readonly override?: OverrideRecord | null | undefined;
  readonly replaces?: OverrideRecord | null | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly answersPreview?: string | undefined;
  readonly onSignMessage?: (() => void) | undefined;
  readonly onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const desktopKeys = useDesktopSigningKeys();
  const display = resolveMessageStandingDisplay({
    message: { createdBy, signature, editedByAgent },
    roster,
    localCheck,
    override,
    replaces,
  });

  if (!display.visible) return null;

  const personName = display.rosterKey?.person ?? display.localCheck?.signerName;
  const ownMessage = isOwnDesktopKey(desktopKeys, signature?.fingerprint);

  const srLabel =
    display.effectiveStanding === "bad_signature"
      ? gt`Bad signature`
      : display.isUnknownKey
        ? gt`Signed by an unknown key`
        : display.effectiveStanding === "person"
          ? personName
            ? gt`Signed by ${{ name: personName }}`
            : gt`Signed message`
          : display.effectiveStanding === "agent"
            ? gt`Agent message`
            : gt`Unsigned message`;

  const inlineLabel =
    display.effectiveStanding === "bad_signature"
      ? gt`Bad signature`
      : display.override?.how === "withdrawn"
        ? gt`Withdrawn ${{ time: formatDayAwareTimestamp(display.override.at, timestampFormat, undefined, undefined, m) }}`
        : display.override?.how === "replaced"
          ? gt`Replaced`
          : display.effectiveStanding === "person" &&
              !ownMessage &&
              display.multiplePeopleInRoster &&
              personName
            ? personName
            : null;

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={180}
        closeDelay={120}
        aria-label={srLabel}
        data-message-standing={display.effectiveStanding}
        render={
          <button
            type="button"
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-xs transition-colors hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring",
              display.effectiveStanding === "bad_signature"
                ? "font-medium text-warning-foreground"
                : display.effectiveStanding === "person"
                  ? "text-foreground"
                  : display.effectiveStanding === "unsigned"
                    ? "text-muted-foreground/65"
                    : "text-muted-foreground",
            )}
          />
        }
      >
        {inlineLabel ? <span className="truncate">{inlineLabel}</span> : null}
        <StandingMarkIcon standing={display.effectiveStanding} size="sm" />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="md" padding="default">
        <PopoverTitle className="sr-only">{srLabel}</PopoverTitle>
        <ProofDetailsContent
          display={display}
          environmentId={environmentId}
          messageRef={messageRef}
          text={text}
          createdAt={createdAt}
          signature={signature}
          clientSurface={clientSurface}
          creationSource={creationSource}
          timestampFormat={timestampFormat}
          answersPreview={answersPreview}
          onSignMessage={onSignMessage}
          onOpenMessageRef={onOpenMessageRef}
        />
      </PopoverPopup>
    </Popover>
  );
}
