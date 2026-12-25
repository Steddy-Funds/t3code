import {
  isLoginNotice,
  type LoginNotice,
  loginSince,
  type UserNotice,
  userNoticeCountTitle,
  userNoticeTitle,
} from "@t3tools/client-runtime/gateway-logins";
import {
  type OutageNotice,
  outageAction,
  outageDetails,
  outageEndKnown,
  outageExplanation,
  outagePlace,
  outageTimeText,
} from "@t3tools/client-runtime/provider-outages";
import { msg, T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { memo, type ReactElement, type ReactNode, useState } from "react";

import {
  useOutageCheck,
  useOutageFormat,
  useOutageLanguage,
  useOutageNotices,
} from "../../state/providerOutages";
import { OutageCheckButton } from "../outages/OutageCheckButton";
import { OutageLinkButton } from "../outages/OutageLinkButton";
import { OutageLogo } from "../outages/OutageLogo";
import { useOutageFixes } from "../outages/useOutageFixes";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";

const ROWS_BEFORE_FOLD = 3;

export const SidebarOutageNotice = memo(function SidebarOutageNotice() {
  const gt = useGT();
  const m = useMessages();
  const language = useOutageLanguage();
  const { notices, dismiss } = useOutageNotices();
  const [unfolded, setUnfolded] = useState(false);
  const [first, second] = notices;
  if (first === undefined) return null;
  const several = second !== undefined;
  const shown = unfolded ? notices : notices.slice(0, ROWS_BEFORE_FOLD);
  const foldable = notices.length - ROWS_BEFORE_FOLD;
  const dismissButton = (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={gt`Dismiss notice`}
          onClick={dismiss}
        >
          <XIcon />
        </Button>
      }
      label={gt`Dismiss until it's over`}
    />
  );
  return (
    <section
      aria-label={several ? m(userNoticeCountTitle(notices)) : m(userNoticeTitle(first, language))}
      data-outage-notice
      className="mx-(--sidebar-row-content-inset) flex max-h-[50svh] flex-col rounded-lg border bg-card text-card-foreground text-xs shadow-xs/5"
    >
      {several ? (
        <header className="flex shrink-0 items-center justify-between gap-2 border-b px-2 py-1.5 font-medium">
          <span>{m(userNoticeCountTitle(notices))}</span>
          {dismissButton}
        </header>
      ) : null}
      <div className="flex min-h-0 flex-col divide-y overflow-y-auto overscroll-contain px-2">
        {shown.map((notice) => {
          const place = { brief: several, dismissButton: several ? null : dismissButton };
          return isLoginNotice(notice) ? (
            <LoginRow key={notice.key} notice={notice} {...place} />
          ) : (
            <OutageRow key={notice.key} notice={notice} {...place} />
          );
        })}
      </div>
      {foldable > 0 ? (
        <footer className="shrink-0 border-t px-2 py-1.5">
          <InlineButton tone="muted" onClick={() => setUnfolded(!unfolded)}>
            {unfolded ? <T>Show less</T> : gt`Show ${{ count: foldable }} more`}
          </InlineButton>
        </footer>
      ) : null}
    </section>
  );
});

interface RowPlace {
  readonly brief: boolean;
  readonly dismissButton: ReactElement | null;
}

function OutageRow({ notice, ...rowPlace }: RowPlace & { readonly notice: OutageNotice }) {
  const { brief } = rowPlace;
  const m = useMessages();
  const format = useOutageFormat();
  const check = useOutageCheck(notice.standing);
  const placeMessage = outagePlace(notice, { brief });
  const placeText = typeof placeMessage === "string" ? placeMessage : m(placeMessage);
  const justChecked = m(msg("Checked just now"));
  const time = check.checkedJustNow ? justChecked : m(outageTimeText(notice, format));
  const timeInPlace = brief && !check.checkedJustNow && outageEndKnown(notice, format);
  const details = outageDetails(notice, format);
  const explained =
    outageExplanation(notice.kind) !== null ||
    details.length > 1 ||
    (details[0]?.models?.includes(", ") ?? false);
  const timeTakesPlace = brief && outageAction(notice)?.type === "check";
  const where = timeTakesPlace ? (
    <div className="grid wrap-anywhere *:col-start-1 *:row-start-1">
      <p className={check.checkedJustNow ? "invisible" : undefined}>{placeText}</p>
      <p className={check.checkedJustNow ? undefined : "invisible"}>{justChecked}</p>
    </div>
  ) : (
    <p className="wrap-anywhere">{placeText}</p>
  );
  return (
    <NoticeRow
      {...rowPlace}
      notice={notice}
      details={explained ? <OutageDetails notice={notice} /> : null}
      place={where}
      time={!brief || timeInPlace ? time : null}
      button={<OutageButton notice={notice} check={check} brief={brief} />}
    />
  );
}

function LoginRow({ notice, ...rowPlace }: RowPlace & { readonly notice: LoginNotice }) {
  const m = useMessages();
  const format = useOutageFormat();
  const [first, second] = notice.logins;
  const since = m(loginSince(first, format));
  return (
    <NoticeRow
      {...rowPlace}
      notice={notice}
      details={
        second === undefined ? null : (
          <ul className="grid gap-1">
            {notice.logins.map((need) => (
              <li key={need.key}>
                <span className="font-medium">{need.login}</span>
                {` · ${m(loginSince(need, format))}`}
              </li>
            ))}
          </ul>
        )
      }
      place={<p className="wrap-anywhere">{second === undefined ? first.login : since}</p>}
      time={second === undefined ? since : null}
      button={
        notice.dashboardUrl === null ? null : (
          <OutageLinkButton url={notice.dashboardUrl}>
            <T>Sign in</T>
          </OutageLinkButton>
        )
      }
    />
  );
}

function NoticeRow({
  notice,
  brief,
  dismissButton,
  details,
  place,
  time,
  button,
}: RowPlace & {
  readonly notice: UserNotice;
  readonly details: ReactNode;
  readonly place: ReactNode;
  readonly time: string | null;
  readonly button: ReactNode;
}) {
  const m = useMessages();
  const language = useOutageLanguage();
  const title = <span>{m(userNoticeTitle(notice, language))}</span>;
  const buttonBesidePlace = brief || time === null;
  return (
    <div className="py-2">
      <div className="flex gap-2">
        <OutageLogo cause={notice} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-1">
            <p className="min-w-0 flex-1 text-pretty font-medium leading-5 wrap-anywhere">
              {details === null ? (
                title
              ) : (
                <SharedTooltipTrigger render={title} label={details} side="right" />
              )}
            </p>
            {dismissButton}
          </div>
          <div className="flex items-end justify-between gap-2 text-2xs text-muted-foreground">
            <div className="min-w-0 flex-1">
              {details === null ? (
                place
              ) : (
                <SharedTooltipTrigger render={<div tabIndex={0} />} label={details} side="right">
                  {place}
                </SharedTooltipTrigger>
              )}
              {brief && time !== null ? <p className="truncate">{time}</p> : null}
            </div>
            {buttonBesidePlace ? button : null}
          </div>
        </div>
      </div>
      {buttonBesidePlace ? null : (
        <div className="mt-1 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <p className="min-w-0 truncate">{time}</p>
          {button}
        </div>
      )}
    </div>
  );
}

function OutageDetails({ notice }: { readonly notice: OutageNotice }) {
  const m = useMessages();
  const format = useOutageFormat();
  const explanation = outageExplanation(notice.kind);
  return (
    <ul className="grid gap-1">
      {explanation === null ? null : <li>{m(explanation)}</li>}
      {outageDetails(notice, format).map(({ environmentId, machine, models, time }) => (
        <li key={environmentId}>
          <span className="font-medium">{machine}</span>
          {models === null ? null : `: ${models}`}
          {` · ${m(time)}`}
        </li>
      ))}
    </ul>
  );
}

function OutageButton({
  notice,
  check,
  brief,
}: {
  readonly notice: OutageNotice;
  readonly check: ReturnType<typeof useOutageCheck>;
  readonly brief: boolean;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { openDetails, openSignIn } = useOutageFixes();
  const action = outageAction(notice);
  const leaveSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };
  switch (action?.type) {
    case undefined:
      return null;
    case "check":
      return <OutageCheckButton check={check} short={brief} />;
    case "sign_in":
      return (
        <Button
          size="xs"
          onClick={() => {
            leaveSidebar();
            openSignIn(action.standing);
          }}
        >
          <T>Sign in</T>
        </Button>
      );
    case "billing":
      return (
        <OutageLinkButton url={action.url}>
          <T>Billing</T>
        </OutageLinkButton>
      );
    case "details":
      return (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            leaveSidebar();
            openDetails(action.standing);
          }}
        >
          <T>Details</T>
        </Button>
      );
  }
}
