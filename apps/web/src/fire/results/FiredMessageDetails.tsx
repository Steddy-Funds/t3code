import {
  findOverrideForMessage,
  resolveQuoteProofDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { EnvironmentId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, SendIcon } from "lucide-react";

import { ProofDetailsContent, StandingMarkIcon } from "~/components/chat/MessageStandingMark";
import { InlineButton } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { useEnvironment } from "~/state/environments";
import {
  useEnvironmentOverrides,
  useEnvironmentRoster,
  useLocalMessageCheck,
} from "~/state/signedMessages";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { useFireTarget } from "./useFireTarget";

type FiredMessage = NonNullable<ReturnType<typeof resolveUserMessagePresentation>["fired"]>;

export function FiredMessageDetails({
  environmentId,
  pictureCount,
  fired,
  timestampFormat,
}: {
  environmentId: EnvironmentId;
  pictureCount: number;
  fired: FiredMessage;
  timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const m = useMessages();
  const { quote, from, screenshots } = fired;
  const roster = useEnvironmentRoster(environmentId);
  const localCheck = useLocalMessageCheck(
    quote.source,
    quote.signature?.armored,
    quote.signature?.statement,
    quote.text,
  );
  const overrides = useEnvironmentOverrides(quote.source.environmentId);
  const liveOverride = overrides ? findOverrideForMessage(overrides.overrides, quote.source) : null;
  const { display, signature, removedKey } = resolveQuoteProofDisplay(quote, roster, {
    localCheck,
    liveOverride,
  });
  const origin = useFireTarget(environmentId, from);
  const machine = useEnvironment(from.environmentId)?.label ?? origin.linked?.label;
  const time = formatDayAwareTimestamp(fired.firedAt, timestampFormat, undefined, undefined, m);
  const leftOut = screenshots
    ? Math.max(0, screenshots.of - screenshots.passed)
    : (fired.leftOut?.length ?? 0);
  const total = screenshots?.of ?? pictureCount + leftOut;
  const person = display.rosterKey?.person ?? quote.signer?.person;
  const signed =
    display.effectiveStanding === "bad_signature"
      ? gt`Bad signature`
      : display.isUnknownKey
        ? gt`Unknown key`
        : display.effectiveStanding === "person"
          ? (person ?? gt`Signed message`)
          : signature
            ? gt`Not checked`
            : gt`Unsigned`;
  const proof =
    display.effectiveStanding === "person" && person ? gt`Signed by ${{ name: person }}` : signed;

  return (
    <span className="inline-flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-xs">
      <Popover>
        <PopoverTrigger render={<InlineButton tone="muted" />}>
          <SendIcon aria-hidden className="me-0.5 size-3" />
          {gt`Fire and forget`}
        </PopoverTrigger>
        <PopoverPopup align="end" width="md">
          <PopoverTitle className="sr-only">{gt`Fire and forget`}</PopoverTitle>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs leading-relaxed wrap-anywhere">
            <dt className="text-muted-foreground">{gt`Fired`}</dt>
            <dd>{machine ? gt`${{ time }} on ${{ machine }}` : time}</dd>
            <dt className="text-muted-foreground">{gt`Passed on by`}</dt>
            <dd>{from.title || gt`Untitled thread`}</dd>
            <dt className="text-muted-foreground">{gt`Signed`}</dt>
            <dd>{signed}</dd>
          </dl>
          {fired.note ? (
            <div className="mt-3 border-t border-border pt-2 text-xs leading-relaxed">
              <p className="text-muted-foreground">{gt`Agent’s note`}</p>
              <p className="mt-1 max-h-44 overflow-auto whitespace-pre-wrap wrap-anywhere">
                {fired.note}
              </p>
            </div>
          ) : null}
          {leftOut > 0 ? (
            <div className="mt-3 text-xs">
              <InlineButton onClick={() => void origin.open()}>
                {gt`Screenshots: ${{ leftOut }} of ${{ total }} left out`}
                <ArrowUpRightIcon aria-hidden className="size-3.5" />
              </InlineButton>
            </div>
          ) : null}
        </PopoverPopup>
      </Popover>
      {display.visible ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={180}
            closeDelay={120}
            aria-label={proof}
            data-message-standing={display.effectiveStanding}
            render={
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              />
            }
          >
            {display.override?.how === "withdrawn"
              ? gt`Withdrawn`
              : display.override?.how === "replaced"
                ? gt`Replaced`
                : null}
            <StandingMarkIcon standing={display.effectiveStanding} />
          </PopoverTrigger>
          <PopoverPopup side="bottom" align="end" width="md">
            <PopoverTitle className="sr-only">{proof}</PopoverTitle>
            <ProofDetailsContent
              display={display}
              environmentId={quote.source.environmentId}
              messageRef={quote.source}
              text={quote.text}
              createdAt={quote.sentAt}
              signature={signature}
              timestampFormat={timestampFormat}
              removedKey={removedKey}
            />
          </PopoverPopup>
        </Popover>
      ) : null}
    </span>
  );
}
