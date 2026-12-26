import {
  type DesktopSigningKeyInfo,
  type EnvironmentId,
  type MessageId,
  type ProjectId,
  type ThreadId,
  type UnsignedMessageSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon, LaptopIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatDayHeading, formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { groupUnsignedMessagesByDay } from "./IdentitySettings.logic";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

function sourceSurfaceLabel(item: UnsignedMessageSummary, gt: ReturnType<typeof useGT>): string {
  switch (item.clientSurface) {
    case "mobile":
      return gt`Phone`;
    case "web":
      return gt`Browser`;
    case "desktop":
      return gt`Desktop`;
    case undefined:
      break;
  }
  switch (item.creationSource) {
    case "mobile":
      return gt`Phone`;
    case "web":
      return gt`Browser`;
    case "mcp":
      return gt`Command line`;
    case "provider":
      return gt`Agent`;
    case "server":
      return gt`Server`;
  }
}

function UnsignedMessageSignControl({
  item,
  resolveKey,
  showKeyLabel,
  disabled,
  isSigning,
  onSign,
}: {
  readonly item: UnsignedMessageSummary;
  readonly resolveKey: (
    environmentId: EnvironmentId,
    projectId: ProjectId | undefined,
  ) => DesktopSigningKeyInfo | null;
  readonly showKeyLabel: boolean;
  readonly disabled: boolean;
  readonly isSigning: boolean;
  readonly onSign: (item: UnsignedMessageSummary, key: DesktopSigningKeyInfo) => void;
}) {
  const gt = useGT();
  const projectId = useQuietThreadShell(item)?.projectId;
  const key = resolveKey(item.environmentId, projectId);
  if (key === null) return null;
  return (
    <div className="flex shrink-0 items-center gap-2">
      {showKeyLabel ? <span className="text-xs text-muted-foreground">{key.github}</span> : null}
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        aria-label={gt`Sign with ${{ github: key.github }}`}
        onClick={() => onSign(item, key)}
      >
        {isSigning ? <LoaderCircleIcon className="animate-spin" /> : null}
        <T>Sign this</T>
      </Button>
    </div>
  );
}

export function IdentityUnsignedMessagesView({
  items,
  isLoading,
  hasError,
  onLoadMore,
  writable,
  canSignOnThisDevice,
  resolveKey,
  showKeyLabel = false,
  onBack,
  onSignMessage,
}: {
  readonly items: ReadonlyArray<UnsignedMessageSummary>;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly onLoadMore: (() => void) | undefined;
  readonly writable: ReadonlySet<EnvironmentId>;
  readonly canSignOnThisDevice: boolean;
  readonly resolveKey: (
    environmentId: EnvironmentId,
    projectId: ProjectId | undefined,
  ) => DesktopSigningKeyInfo | null;
  readonly showKeyLabel?: boolean;
  readonly onBack: () => void;
  readonly onSignMessage: (
    item: UnsignedMessageSummary,
    key: DesktopSigningKeyInfo,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [signingKey, setSigningKey] = useState<string | null>(null);

  const grouped = groupUnsignedMessagesByDay(items, (iso) =>
    formatDayHeading(iso, undefined, messages),
  );

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };

  const handleSign = async (item: UnsignedMessageSummary, selectedKey: DesktopSigningKeyInfo) => {
    const key = `${item.environmentId}:${item.threadId}:${item.messageId}`;
    setSigningKey(key);
    await onSignMessage(item, selectedKey);
    setSigningKey((current) => (current === key ? null : current));
  };

  const headerStatus = !canSignOnThisDevice ? (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <LaptopIcon className="size-3.5" aria-hidden />
      <T>Sign in the Mac app</T>
    </span>
  ) : null;

  return (
    <SettingsPageContainer>
      <div className="flex items-center justify-between gap-3 px-3 sm:px-4">
        <Button size="xs" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          <T>Identity</T>
        </Button>
        {headerStatus}
      </div>

      {hasError ? (
        <div role="alert" className="px-4 text-sm text-destructive">
          <T>Could not load unsigned messages</T>
        </div>
      ) : null}
      {isLoading && grouped.length === 0 ? (
        <SettingsSection title={gt`Unsigned messages`}>
          <div className={`${ITEM_ROW_CLASSNAME} text-sm text-muted-foreground`}>
            <T>Loading</T>
          </div>
        </SettingsSection>
      ) : grouped.length === 0 && !hasError ? (
        <SettingsSection title={gt`Unsigned messages`}>
          <div className={`${ITEM_ROW_CLASSNAME} text-sm text-muted-foreground`}>
            <T>No unsigned messages</T>
          </div>
        </SettingsSection>
      ) : (
        grouped.map((group) => (
          <SettingsSection key={group.heading} title={group.heading}>
            {group.items.map((item) => {
              const rowId = `${item.environmentId}:${item.threadId}:${item.messageId as MessageId}`;
              const isSigning = signingKey === rowId;
              return (
                <div
                  key={rowId}
                  className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between`}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="whitespace-pre-wrap wrap-anywhere text-sm text-foreground">
                      {item.text}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <button
                        type="button"
                        className="inline-flex min-w-0 items-center gap-1 text-foreground/80 underline-offset-2 hover:text-foreground hover:underline"
                        onClick={() => openThread(item.environmentId, item.threadId)}
                      >
                        <span className="truncate">{item.threadTitle || gt`Untitled thread`}</span>
                        <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
                      </button>
                      <span>{sourceSurfaceLabel(item, gt)}</span>
                      <span>{formatShortTimestamp(item.sentAt, timestampFormat)}</span>
                    </div>
                  </div>
                  {canSignOnThisDevice && writable.has(item.environmentId) ? (
                    <UnsignedMessageSignControl
                      item={item}
                      resolveKey={resolveKey}
                      showKeyLabel={showKeyLabel}
                      disabled={signingKey !== null}
                      isSigning={isSigning}
                      onSign={(target, selectedKey) => void handleSign(target, selectedKey)}
                    />
                  ) : null}
                </div>
              );
            })}
          </SettingsSection>
        ))
      )}
      {onLoadMore ? (
        <Button
          variant="outline"
          size="sm"
          disabled={isLoading}
          onClick={onLoadMore}
        >{gt`Load more`}</Button>
      ) : null}
    </SettingsPageContainer>
  );
}
