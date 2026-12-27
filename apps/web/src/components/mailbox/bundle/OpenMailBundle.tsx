import type { MailIcons } from "@t3tools/client-runtime/state/mailbox";
import {
  bundleVoiceOwnerKey,
  nextMailAfterBundle,
  type OpenMailBundleSummary,
} from "@t3tools/client-runtime/state/mailBundle";
import type { EnvironmentId, MailId, MailSummary } from "@t3tools/contracts";
import { Link, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon, CircleAlertIcon, LayersIcon, XIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useIsVoiceSendPending } from "~/speech/voiceInputSession";
import { useCanDelayMail } from "~/state/mailbox";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import {
  ComposerDockResizeHandle,
  useComposerDockWidthStore,
} from "../../chat/ComposerDockResizeHandle";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../ui/alert";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { useSidebarMobile, useSidebarVisibility } from "../../ui/sidebar";
import { MailboxAwayNotice } from "../MailboxAwayNotice";
import { MailboxShell } from "../MailboxShell";
import { MailDelayButton } from "../MailDelay";
import { getHeldMailIds } from "../mailSend";
import { MailUndoNotice } from "../MailUndoNotice";
import { MailVoiceProvider } from "../MailVoice";
import { MailBundleComposer } from "./MailBundleComposer";
import { MailBundleDetailsButton } from "./MailBundleDetailsButton";
import { MailBundleItemRow } from "./MailBundleItemRow";
import { useMailBundle } from "./useMailBundle";

export function OpenMailBundle({
  environmentId,
  bundle,
  icons,
  queue,
}: {
  readonly environmentId: EnvironmentId;
  readonly bundle: OpenMailBundleSummary;
  readonly icons: MailIcons;
  readonly queue: ReadonlyArray<MailSummary>;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const dockWidth = useComposerDockWidthStore(({ width }) => width);
  const isSidebarVisible = useSidebarVisibility();
  const { isMobile } = useSidebarMobile();
  const canDelay = useCanDelayMail(environmentId);
  const goOn = useGoOnBundle(bundle, queue);
  const control = useMailBundle(environmentId, bundle, { onSent: goOn });
  const voiceGroup = bundleVoiceOwnerKey(environmentId, bundle.id);
  const sendPending = useIsVoiceSendPending(voiceGroup);
  const allUsersTurn = control.rows.every((row) => row.usersTurn);
  const blockerMailId = control.blocker?.mailId ?? null;
  const { blockedSends } = control;
  const blockerRef = useRef<HTMLDivElement>(null);
  const blockerRowIndex =
    blockerMailId === null
      ? -1
      : control.rows.findIndex(({ summary }) => summary.id === blockerMailId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a send blocked far down a long bundle shows why at its top
  useEffect(() => {
    if (blockedSends === 0) return;
    blockerRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [blockedSends]);

  const jumpToRow = (mailId: MailId) => {
    control.setExpanded(mailId, true);
    document
      .querySelector(`[data-mail-bundle-item="${CSS.escape(mailId)}"]`)
      ?.scrollIntoView({ block: "center", inline: "nearest" });
  };

  const page = (
    <MailboxShell
      header={
        <>
          {isMobile ? (
            <Button size="sm" variant="ghost" className="-ms-2" render={<Link to="/mailbox" />}>
              <ChevronLeftIcon />
              <T context="mailbox">Mail</T>
            </Button>
          ) : null}
          {isMobile ? (
            <span className="flex flex-1 justify-center">
              <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </span>
          ) : (
            <>
              <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span
                className="min-w-0 flex-1 truncate text-sm font-medium"
                dir={textDirection(bundle.title)}
              >
                {bundle.title}
              </span>
            </>
          )}
          <div className="flex items-center gap-1">
            {allUsersTurn && canDelay ? (
              <MailDelayButton
                mailRef={{ environmentId, mailId: bundle.leadMailId }}
                mailIds={bundle.mails.map(({ id }) => id)}
                bundleId={bundle.id}
                mailTitle={bundle.title}
                previousUntil={null}
                disabled={control.sending || sendPending}
                onDelayed={goOn}
              />
            ) : null}
            <MailBundleDetailsButton rows={control.rows} />
          </div>
        </>
      }
    >
      <div className="@container/mail min-h-0 flex-1">
        <div
          tabIndex={-1}
          data-workspace-focus-default={isMobile ? "" : undefined}
          className="flex h-full flex-col overflow-y-auto outline-none scrollbar-gutter-both @min-[60rem]/mail:scrollbar-gutter-auto @min-[60rem]/mail:flex-row @min-[60rem]/mail:overflow-hidden"
          style={
            {
              "--chat-composer-dock-size": dockWidth === null ? undefined : `${dockWidth}px`,
            } as React.CSSProperties
          }
        >
          <div
            tabIndex={-1}
            className="min-w-0 outline-none @min-[60rem]/mail:flex-1 scrollbar-gutter-both @min-[60rem]/mail:overflow-y-auto"
          >
            <article className="mx-auto w-full max-w-160 px-(--workspace-gutter-start) pt-2 pb-6 @min-[60rem]/mail:max-w-172 @min-[60rem]/mail:pb-12">
              <h1 className="text-lg font-semibold wrap-anywhere" dir={textDirection(bundle.title)}>
                {bundle.title}
              </h1>
              <p className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2 border-b border-border pb-4 text-xs text-muted-foreground">
                <span>
                  {`${gt`${{ count: bundle.mails.length }} asks`} · ${formatRelativeTimeLabel(bundle.queuedAt, now, m)}`}
                </span>
                {bundle.isExternal ? (
                  <Badge variant="secondary">
                    {gt({ context: "mail from an agent outside this app" })`External`}
                  </Badge>
                ) : null}
              </p>
              {bundle.message ? (
                <p
                  className="mt-4 text-sm text-foreground/90 whitespace-pre-wrap wrap-anywhere"
                  dir={textDirection(bundle.message)}
                >
                  {bundle.message}
                </p>
              ) : null}
              <div
                ref={blockerRef}
                role="alert"
                aria-live="assertive"
                aria-atomic="true"
                className="scroll-mt-4"
              >
                {control.blocker !== null ? (
                  <Alert
                    key={blockedSends}
                    role="presentation"
                    variant="error"
                    className="mt-4"
                    controlAlignment="first-line"
                  >
                    <CircleAlertIcon />
                    <AlertTitle>{control.blocker.title}</AlertTitle>
                    <AlertDescription>{control.blocker.description}</AlertDescription>
                    <AlertAction>
                      {blockerMailId !== null && blockerRowIndex >= 0 ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => jumpToRow(blockerMailId)}
                        >
                          {gt`View row ${{ row: blockerRowIndex + 1 }}`}
                        </Button>
                      ) : null}
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Dismiss`}
                        onClick={control.dismissBlocker}
                      >
                        <XIcon />
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : null}
              </div>
              <div className="mt-4 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {control.rows.map((row) => (
                  <MailBundleItemRow
                    key={row.summary.id}
                    row={row}
                    icon={
                      row.detail?.icon ??
                      (row.summary.iconId === undefined ? null : icons[row.summary.iconId])
                    }
                    control={control}
                    isBlockerRow={control.blocker?.mailIds.includes(row.summary.id) ?? false}
                  />
                ))}
              </div>
            </article>
          </div>
          <aside className="relative contents @min-[60rem]/mail:flex @min-[60rem]/mail:w-[clamp(20rem,var(--chat-composer-dock-size,33%),50%)] @min-[60rem]/mail:shrink-0 @min-[60rem]/mail:flex-col @min-[60rem]/mail:border-s @min-[60rem]/mail:border-border">
            <ComposerDockResizeHandle className="hidden @min-[60rem]/mail:block" />
            <div className="sticky bottom-0 z-10 mt-auto shrink-0 bg-background pt-1 pb-3 @min-[60rem]/mail:static @min-[60rem]/mail:mt-auto">
              <div className="mx-auto flex w-full max-w-160 flex-col gap-2 px-(--workspace-gutter-start) @min-[60rem]/mail:mx-0 @min-[60rem]/mail:max-w-none @min-[60rem]/mail:px-3">
                <MailboxAwayNotice />
                {isSidebarVisible ? null : <MailUndoNotice />}
                <MailBundleComposer control={control} icons={icons} />
              </div>
            </div>
          </aside>
        </div>
      </div>
    </MailboxShell>
  );
  return <MailVoiceProvider group={voiceGroup}>{page}</MailVoiceProvider>;
}

function useGoOnBundle(bundle: OpenMailBundleSummary, queue: ReadonlyArray<MailSummary>) {
  const router = useRouter();
  const { isMobile } = useSidebarMobile();
  return useStableCallback(() => {
    const here = bundle.mails.some(
      ({ id }) =>
        router.state.location.pathname ===
        router.buildLocation({ to: "/mailbox/$mailId", params: { mailId: id } }).pathname,
    );
    if (!here) return;
    const held = getHeldMailIds();
    const available = queue.filter(({ id }) => !held.has(id));
    const remaining = bundle.mails.find(({ id }) => available.some((each) => each.id === id));
    const next = remaining?.id ?? (isMobile ? null : nextMailAfterBundle(available, bundle));
    if (next !== null) requestWorkspaceFocus({ area: "mailbox" });
    void (next === null
      ? router.navigate({ to: "/mailbox" })
      : router.navigate({ to: "/mailbox/$mailId", params: { mailId: next } }));
  });
}
