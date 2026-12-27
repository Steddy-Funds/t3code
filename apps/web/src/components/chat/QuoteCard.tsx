import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  diffQuotedWords,
  findOverrideForMessage,
  inspectQuoteAnswers,
  quoteCardStanding,
  resolveQuoteProofDisplay,
  signatureProblemMessage,
  uncheckedQuoteWords,
} from "@t3tools/client-runtime/signed-message-ui";
import type { MessageStanding, QuoteContextRecord } from "@t3tools/contracts";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ClockIcon,
  CornerDownRightIcon,
  ExternalLinkIcon,
  HelpCircleIcon,
  QuoteIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { use, useState, type ReactNode } from "react";

import { useQuietThreadShellSelector } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { identityEnvironment } from "~/state/identity";
import { useLinkedEnvironments } from "~/state/peerLinks";
import {
  useEnvironmentOverrides,
  useEnvironmentRoster,
  useLocalMessageCheck,
  useOffersSignedMessages,
} from "~/state/signedMessages";
import { useEnvironmentQuery } from "~/state/query";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ProofDetailsContent, StandingMarkIcon } from "./MessageStandingMark";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";

const LONG_WORDS_CHARS = 320;
const LONG_WORDS_LINES = 5;
const LONG_ANSWERS_CHARS = 180;
const LONG_ANSWERS_LINES = 3;

const selectShellTitle = (shell: { readonly title: string } | null) =>
  shell === null ? null : shell.title.trim();

function isLongText(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  return text.split(/\r?\n/).length > maxLines;
}

export function renderWithFocus(words: string, focus: string | undefined): ReactNode {
  if (!focus) return words;
  const idx = words.indexOf(focus);
  if (idx < 0) return words;
  return (
    <>
      {words.slice(0, idx)}
      <mark className="rounded-xs bg-warning/25 px-0.5 text-inherit">{focus}</mark>
      {words.slice(idx + focus.length)}
    </>
  );
}

function renderQuotedWordDiff(original: string, carried: string): ReactNode {
  const parts = diffQuotedWords(original, carried);
  let offset = 0;
  return parts.map((segment) => {
    const start = offset;
    offset += segment.text.length;
    if (segment.kind === "removed") {
      return (
        <del
          key={`${start}:r:${segment.text}`}
          className="text-muted-foreground line-through decoration-warning-foreground/80"
        >
          {segment.text}
        </del>
      );
    }
    if (segment.kind === "added") {
      return (
        <u
          key={`${start}:a:${segment.text}`}
          className="decoration-warning-foreground decoration-2 underline-offset-2"
        >
          {segment.text}
        </u>
      );
    }
    return segment.text;
  });
}

export function QuoteCard({
  context,
  record,
  copyMarkdown,
  senderLabel,
  senderStanding,
  onExpand,
}: {
  readonly context?: Pick<
    TimelineRowSharedState,
    "activeThreadEnvironmentId" | "timestampFormat" | "onOpenThread" | "onOpenMessageRef"
  >;
  readonly record: QuoteContextRecord;
  readonly copyMarkdown?: string | undefined;
  readonly senderLabel?: string | undefined;
  readonly senderStanding?: MessageStanding | undefined;
  readonly onExpand?: (() => void) | undefined;
}) {
  const timeline = use(TimelineRowCtx);
  const ctx = context ?? timeline;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const offersSignedMessages = useOffersSignedMessages(ctx.activeThreadEnvironmentId);
  const roster = useEnvironmentRoster(ctx.activeThreadEnvironmentId);
  const [wordsExpanded, setWordsExpanded] = useState(false);
  const [answersExpanded, setAnswersExpanded] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);

  const query = useEnvironmentQuery(
    record.quote === undefined && offersSignedMessages
      ? identityEnvironment.resolveQuote({
          environmentId: ctx.activeThreadEnvironmentId,
          input: { request: record.request },
        })
      : null,
  );

  const quote = record.quote ?? query.data ?? null;
  const resolvedQuote = quote && quote.found !== "not_found" ? quote : null;
  const quoteMessageRef =
    resolvedQuote && resolvedQuote.source.threadId.length > 0 ? resolvedQuote.source : null;
  const localCheck = useLocalMessageCheck(
    quoteMessageRef,
    resolvedQuote?.signature?.armored,
    resolvedQuote?.signature?.statement,
    resolvedQuote?.text,
  );
  const sourceOverrides = useEnvironmentOverrides(
    resolvedQuote ? resolvedQuote.source.environmentId : null,
  );
  const attestedEnvironment = useEnvironment(
    quote && quote.found === "original" && quote.attestedBy ? quote.attestedBy : null,
  );
  const sourceEnvironment = useEnvironment(
    quote && quote.found === "original" ? quote.source.environmentId : null,
  );
  const linkedEnvironments = useLinkedEnvironments(
    quote &&
      quote.found === "original" &&
      quote.source.environmentId !== ctx.activeThreadEnvironmentId &&
      sourceEnvironment === null
      ? ctx.activeThreadEnvironmentId
      : null,
    quote && quote.found === "original" ? quote.source.environmentId : undefined,
  );
  const originalThreadRef =
    quote && quote.found === "original" && quote.source.threadId.length > 0
      ? scopeThreadRef(quote.source.environmentId, quote.source.threadId)
      : null;
  const originalThreadTitle = useQuietThreadShellSelector(originalThreadRef, selectShellTitle);

  if (!quote) {
    const words = uncheckedQuoteWords(record);
    return (
      <div
        data-markdown-copy={copyMarkdown}
        data-quote-card="unchecked"
        className="space-y-1.5 border-s-2 border-s-border/70 ps-3 py-0.5 text-left text-xs"
      >
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <QuoteIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>
            <T>Not checked</T>
          </span>
        </div>
        {words ? (
          <div className="whitespace-pre-wrap wrap-break-word text-foreground">{words}</div>
        ) : null}
      </div>
    );
  }

  if (quote.found === "not_found") {
    const missingId = quote.claimed?.messageId ?? record.label;
    const isTimeout = quote.reason === "timeout";
    return (
      <div
        data-markdown-copy={copyMarkdown}
        data-quote-card={isTimeout ? "timeout" : "not_found"}
        className="space-y-1.5 border-s-2 border-s-warning-foreground/70 ps-3 py-0.5 text-left text-xs"
      >
        <div className="flex items-center gap-1.5 font-medium text-warning-foreground">
          {isTimeout ? (
            <ClockIcon aria-hidden="true" className="size-3.5 shrink-0" />
          ) : (
            <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
          )}
          <span>
            {isTimeout ? (
              <T>
                Could not reach the other machine in time to check message <Var>{missingId}</Var>
              </T>
            ) : (
              <T>
                Quote cannot be found for message <Var>{missingId}</Var>
              </T>
            )}
          </span>
        </div>
        {quote.text ? (
          <div className="space-y-0.5 text-foreground">
            <div className="flex items-center gap-1 text-muted-foreground text-2xs">
              {roster !== null && roster.keys.length > 0 && senderStanding ? (
                <StandingMarkIcon standing={senderStanding} size="xs" />
              ) : null}
              <span>{senderLabel ? gt`${{ sender: senderLabel }}’s words` : gt`Quoted words`}</span>
            </div>
            <div className="whitespace-pre-wrap wrap-break-word">{quote.text}</div>
          </div>
        ) : null}
      </div>
    );
  }

  const liveOverride =
    quoteMessageRef && sourceOverrides
      ? findOverrideForMessage(sourceOverrides.overrides, quoteMessageRef)
      : null;

  const {
    display: proofDisplay,
    signature: proofSignature,
    removedKey: quoteRemovedKey,
  } = resolveQuoteProofDisplay(quote, roster, { localCheck, liveOverride });

  const standing: MessageStanding = proofDisplay.effectiveStanding;
  const showProof = proofDisplay.visible;
  const authorName = !showProof
    ? quote.author.createdBy === "agent"
      ? gt`Agent`
      : gt`Quote`
    : standing === "bad_signature"
      ? gt`Bad signature`
      : (quote.signer?.person ?? (quote.author.createdBy === "agent" ? gt`Agent` : gt`Unsigned`));

  const openMessageRef = (ref: {
    readonly environmentId: typeof quote.source.environmentId;
    readonly threadId: typeof quote.source.threadId;
    readonly messageId: typeof quote.source.messageId;
  }) => {
    if (ctx.onOpenMessageRef) {
      ctx.onOpenMessageRef(ref);
      return;
    }
    ctx.onOpenThread(ref.threadId, ref.environmentId);
  };

  const canOpenOriginal =
    quote.found === "original" &&
    quote.source.threadId.length > 0 &&
    (quote.source.environmentId === ctx.activeThreadEnvironmentId ||
      sourceEnvironment !== null ||
      linkedEnvironments.has(quote.source.environmentId));

  const openOriginal = () => {
    if (quote.found !== "original" || quote.source.threadId.length === 0) return;
    openMessageRef(quote.source);
  };

  const answersInspection = inspectQuoteAnswers(quote.answers);
  const primaryAnswer = answersInspection.primaryAnswer;
  const answerMismatch = answersInspection.hasMismatch;
  const answerUncovered = answersInspection.hasUncovered;
  const answerUncheckedHash = answersInspection.hasUncheckedHash;

  const wordsLong = isLongText(quote.text, LONG_WORDS_CHARS, LONG_WORDS_LINES);
  const answersLong =
    primaryAnswer !== null &&
    isLongText(primaryAnswer.text, LONG_ANSWERS_CHARS, LONG_ANSWERS_LINES);

  const override = liveOverride
    ? {
        by: liveOverride.by,
        how: liveOverride.how,
        at: liveOverride.at,
        ...(liveOverride.text.trim().length > 0 ? { reason: liveOverride.text } : {}),
      }
    : quote.overridden;
  const isOverridden = override !== undefined;
  const carriedText = quote.found === "original" ? quote.carriedText : undefined;
  const carriedDiffers = carriedText !== undefined && carriedText !== quote.text;
  const laterFromSigner = quote.laterFromSigner;
  const attestedByLabel =
    quote.found === "original" && quote.attestedBy
      ? (attestedEnvironment?.label ?? quote.attestedBy)
      : null;

  const quoteProblem = !showProof
    ? null
    : proofSignature?.verdict.is === "bad"
      ? m(signatureProblemMessage(proofSignature.verdict.why, quoteRemovedKey, locale))
      : localCheck?.verdict.is === "bad"
        ? m(signatureProblemMessage(localCheck.verdict.why, null, locale))
        : null;

  const statusBadge = (() => {
    if (override?.how === "withdrawn") {
      return (
        <Badge variant="warning" size="sm">
          <T>Withdrawn</T>
        </Badge>
      );
    }
    if (override?.how === "replaced") {
      return (
        <Badge variant="warning" size="sm">
          <T>Replaced</T>
        </Badge>
      );
    }
    if (carriedDiffers) {
      return (
        <Badge variant="warning" size="sm">
          <T>Passed on with other words</T>
        </Badge>
      );
    }
    if (answerMismatch) {
      return (
        <SharedTooltipTrigger
          render={
            <Badge variant="warning" size="sm">
              <T>Answered a different text</T>
            </Badge>
          }
          label={gt`Not the text seen when signing`}
        />
      );
    }
    if (answerUncovered || answerUncheckedHash) {
      return (
        <SharedTooltipTrigger
          render={
            <Badge variant="outline" size="sm">
              <T>Answered text not signed</T>
            </Badge>
          }
          label={
            answerUncovered
              ? gt`The signature does not cover the answered message`
              : gt`The signature covers only the answered message id`
          }
        />
      );
    }
    if (quote.found === "carried") {
      const carriedValid = quote.signature?.verdict.is === "valid";
      return (
        <SharedTooltipTrigger
          render={
            <Badge variant="outline" size="sm">
              <T>Original not reachable</T>
            </Badge>
          }
          label={
            carriedValid
              ? gt`The signature is valid, but the original server did not answer.`
              : gt`The original server did not answer.`
          }
        />
      );
    }
    if (attestedByLabel) {
      return (
        <Badge variant="outline" size="sm">
          <T>
            According to <Var>{attestedByLabel}</Var>
          </T>
        </Badge>
      );
    }
    return null;
  })();

  const laterMessagesLabel =
    laterFromSigner.signed === 0 && laterFromSigner.unsigned > 0
      ? gt`${plural(
          { count: laterFromSigner.unsigned },
          {
            one: part`${{ count: laterFromSigner.unsigned }} later unsigned message there`,
            other: part`${{ count: laterFromSigner.unsigned }} later unsigned messages there`,
          },
        )}`
      : laterFromSigner.unsigned > 0
        ? gt`${plural(
            { count: laterFromSigner.signed },
            {
              one: part`${{ count: laterFromSigner.signed }} later message there`,
              other: part`${{ count: laterFromSigner.signed }} later messages there`,
            },
          )} and ${{ unsigned: laterFromSigner.unsigned }} unsigned`
        : gt`${plural(
            { count: laterFromSigner.signed },
            {
              one: part`${{ count: laterFromSigner.signed }} later message there`,
              other: part`${{ count: laterFromSigner.signed }} later messages there`,
            },
          )}`;

  return (
    <div
      data-markdown-copy={copyMarkdown}
      data-quote-card={quote.found}
      data-quote-standing={showProof ? standing : undefined}
      className={cn(
        "space-y-1.5 border-s-2 ps-3 py-0.5 text-left text-xs text-foreground",
        !showProof
          ? "border-s-border"
          : standing === "person"
            ? "border-s-primary/70"
            : standing === "bad_signature"
              ? "border-s-warning-foreground/70"
              : standing === "unsigned"
                ? "border-s-border/80 border-dashed"
                : "border-s-border",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {showProof ? (
          <Popover>
            <PopoverTrigger
              openOnHover
              delay={180}
              closeDelay={120}
              render={
                <button
                  type="button"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm font-semibold text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                />
              }
            >
              <StandingMarkIcon standing={standing} size="sm" />
              <span>{authorName}</span>
            </PopoverTrigger>
            <PopoverPopup side="bottom" align="start" width="md" padding="default">
              <PopoverTitle className="sr-only">{authorName}</PopoverTitle>
              <ProofDetailsContent
                display={proofDisplay}
                environmentId={quote.source.environmentId}
                messageRef={quoteMessageRef}
                text={quote.text}
                createdAt={quote.sentAt}
                signature={proofSignature}
                timestampFormat={ctx.timestampFormat}
                answersPreview={primaryAnswer?.text}
                removedKey={quoteRemovedKey}
                onOpenMessageRef={openMessageRef}
              />
            </PopoverPopup>
          </Popover>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
            <QuoteIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{authorName}</span>
          </span>
        )}

        {canOpenOriginal ? (
          <button
            type="button"
            onClick={openOriginal}
            className="inline-flex min-w-0 max-w-48 cursor-pointer items-center gap-1 truncate text-muted-foreground hover:text-foreground hover:underline"
          >
            <span className="truncate">{originalThreadTitle || <T>Original</T>}</span>
            <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
          </button>
        ) : null}

        {quote.sentAt ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {formatDayAwareTimestamp(quote.sentAt, ctx.timestampFormat, undefined, undefined, m)}
          </span>
        ) : null}

        {statusBadge ? <span className="ms-auto shrink-0">{statusBadge}</span> : null}
      </div>

      {quoteProblem ? <div className="font-medium text-destructive">{quoteProblem}</div> : null}

      {primaryAnswer ? (
        <div className="space-y-1 border-s border-border/80 ps-2 text-muted-foreground">
          <div className="flex items-start gap-1.5">
            <CornerDownRightIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
            <div
              className={cn(
                "min-w-0 whitespace-pre-wrap wrap-break-word",
                answersLong && !answersExpanded && "line-clamp-3",
              )}
            >
              {primaryAnswer.text}
            </div>
          </div>
          {answersLong ? (
            <button
              type="button"
              onClick={() => {
                if (!answersExpanded) onExpand?.();
                setAnswersExpanded((value) => !value);
              }}
              className="inline-flex cursor-pointer items-center gap-1 ps-4.5 text-muted-foreground hover:text-foreground hover:underline"
            >
              {answersExpanded ? <T>Show less</T> : <T>Show whole message</T>}
              <ChevronDownIcon
                aria-hidden="true"
                className={cn("size-3 transition-transform", answersExpanded && "rotate-180")}
              />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className={cn(
          "whitespace-pre-wrap wrap-break-word text-sm leading-relaxed",
          isOverridden && "line-through opacity-70",
          wordsLong && !wordsExpanded && "line-clamp-5",
        )}
      >
        {renderWithFocus(quote.text, quote.focus)}
      </div>

      {wordsLong ? (
        <button
          type="button"
          onClick={() => {
            if (!wordsExpanded) onExpand?.();
            setWordsExpanded((value) => !value);
          }}
          className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
        >
          {wordsExpanded ? <T>Show less</T> : <T>Show whole message</T>}
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3 transition-transform", wordsExpanded && "rotate-180")}
          />
        </button>
      ) : null}

      {override?.how === "withdrawn" && override.reason ? (
        <div className="flex items-baseline gap-2 pt-1">
          <span className="shrink-0 text-muted-foreground">
            <T>Reason</T>
          </span>
          <span className="min-w-0 text-foreground">{override.reason}</span>
        </div>
      ) : null}

      {override?.how === "replaced" ? (
        <div className="flex items-baseline gap-2 pt-1">
          <span className="shrink-0 text-muted-foreground">
            <T>Replaced by</T>
          </span>
          <button
            type="button"
            onClick={() => openMessageRef(override.by)}
            className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-foreground hover:underline"
          >
            <span className="truncate">
              <T>View replacement</T>
            </span>
            <ExternalLinkIcon
              aria-hidden="true"
              className="size-3 shrink-0 text-muted-foreground"
            />
          </button>
        </div>
      ) : null}

      {carriedDiffers ? (
        <div className="space-y-1 pt-1">
          {compareOpen ? (
            <div className="space-y-0.5 pt-0.5">
              <div className="text-muted-foreground text-2xs">
                {senderLabel ? gt`${{ sender: senderLabel }} sent` : gt`Passed on as`}
              </div>
              <div className="whitespace-pre-wrap wrap-break-word text-foreground">
                {renderQuotedWordDiff(quote.text, carriedText ?? "")}
              </div>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => {
              if (!compareOpen) onExpand?.();
              setCompareOpen((value) => !value);
            }}
            className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
          >
            {compareOpen ? <T>Hide</T> : <T>Compare</T>}
            <ChevronDownIcon
              aria-hidden="true"
              className={cn("size-3 transition-transform", compareOpen && "rotate-180")}
            />
          </button>
        </div>
      ) : null}

      {laterFromSigner.signed > 0 || laterFromSigner.unsigned > 0 ? (
        <div className="pt-1">
          {canOpenOriginal ? (
            <button
              type="button"
              onClick={openOriginal}
              className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
            >
              <span>{laterMessagesLabel}</span>
              <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
            </button>
          ) : (
            <span className="text-muted-foreground">{laterMessagesLabel}</span>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function FoldedQuoteChips({
  records,
}: {
  readonly records: ReadonlyArray<QuoteContextRecord>;
}) {
  const ctx = use(TimelineRowCtx);
  const roster = useEnvironmentRoster(ctx.activeThreadEnvironmentId);
  const gt = useGT();
  if (records.length === 0 || !roster || roster.keys.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {records.slice(0, 3).map((record) => {
        const quote = record.quote;
        if (!quote) {
          return (
            <span
              key={record.contextId}
              className="inline-flex max-w-32 items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-2xs text-muted-foreground"
            >
              <QuoteIcon aria-hidden="true" className="size-2.5 shrink-0 text-muted-foreground" />
              <span className="hidden truncate sm:inline">
                <T>Not checked</T>
              </span>
            </span>
          );
        }
        if (quote.found === "not_found") {
          const isTimeout = quote.reason === "timeout";
          return (
            <span
              key={record.contextId}
              className="inline-flex max-w-32 items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-2xs text-warning-foreground"
            >
              <QuoteIcon aria-hidden="true" className="size-2.5 shrink-0 text-muted-foreground" />
              <span className="hidden truncate sm:inline">
                {isTimeout ? gt`Timed out` : gt`Not found`}
              </span>
              {isTimeout ? (
                <ClockIcon aria-hidden="true" className="size-3 shrink-0" />
              ) : (
                <HelpCircleIcon aria-hidden="true" className="size-3 shrink-0" />
              )}
            </span>
          );
        }
        const rawStanding = quoteCardStanding(quote, roster);
        const standing: MessageStanding = rawStanding === "not_found" ? "unsigned" : rawStanding;
        const chipName =
          standing === "bad_signature"
            ? gt`Bad signature`
            : (quote.signer?.person ??
              (quote.author.createdBy === "agent" ? gt`Agent` : gt`Unsigned`));
        return (
          <span
            key={record.contextId}
            className="inline-flex max-w-32 items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-2xs text-foreground"
          >
            <QuoteIcon aria-hidden="true" className="size-2.5 shrink-0 text-muted-foreground" />
            <span className="hidden truncate sm:inline">{chipName}</span>
            <StandingMarkIcon standing={standing} size="xs" />
          </span>
        );
      })}
    </span>
  );
}
