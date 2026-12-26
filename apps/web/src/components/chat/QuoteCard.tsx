import {
  parseQuoteRequestPreview,
  quoteCardStanding,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  type MessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  EnvironmentId,
  MessageId,
  MessageSignature,
  MessageStanding,
  Quote,
  QuoteContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  CornerDownRightIcon,
  ExternalLinkIcon,
  QuoteIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { use, useState, type ReactNode } from "react";

import { useEnvironment } from "~/state/environments";
import { identityEnvironment } from "~/state/identity";
import { useEnvironmentRoster, useOffersSignedMessages } from "~/state/signedMessages";
import { useEnvironmentQuery } from "~/state/query";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ProofDetailsContent, StandingMarkIcon } from "./MessageStandingMark";
import { TimelineRowCtx } from "./timelineRowContext";

const LONG_WORDS_CHARS = 320;
const LONG_WORDS_LINES = 5;
const LONG_ANSWERS_CHARS = 180;
const LONG_ANSWERS_LINES = 3;

function isLongText(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  return text.split(/\r?\n/).length > maxLines;
}

function renderWithFocus(words: string, focus: string | undefined): ReactNode {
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

function renderSimpleDiff(original: string, carried: string): ReactNode {
  const originalTokens = original.split(/(\s+)/);
  const carriedTokens = carried.split(/(\s+)/);
  const originalSet = new Set(originalTokens.filter((token) => token.trim().length > 0));
  let offset = 0;
  return carriedTokens.map((token) => {
    const start = offset;
    offset += token.length;
    return token.trim().length > 0 && !originalSet.has(token) ? (
      <u
        key={`${start}:${token}`}
        className="decoration-warning-foreground decoration-2 underline-offset-2"
      >
        {token}
      </u>
    ) : (
      token
    );
  });
}

function buildFallbackQuote(
  record: QuoteContextRecord,
  fallbackEnvironmentId: EnvironmentId,
): Quote | null {
  const preview = parseQuoteRequestPreview(record.request);
  if (!preview.words) return null;
  const signerName = preview.signers[0]?.replace(/^[^:]+:/, "").trim();
  const source = {
    environmentId: (preview.environmentId ?? fallbackEnvironmentId) as EnvironmentId,
    threadId: (preview.threadId ?? "") as ThreadId,
    messageId: (preview.messageId ?? "") as MessageId,
  };
  return {
    found: "original",
    source,
    text: preview.words,
    author: { createdBy: "user" },
    ...(signerName
      ? {
          signer: {
            person: signerName,
            github: [],
            role: "person",
          },
        }
      : {}),
    sentAt: preview.date ?? new Date().toISOString(),
    ...(preview.focus ? { focus: preview.focus } : {}),
    laterFromSigner: { signed: 0, unsigned: 0 },
  };
}

function buildQuoteProofDisplay(
  quote: Extract<Quote, { found: "original" | "carried" }>,
  roster: ReturnType<typeof useEnvironmentRoster>,
): { readonly display: MessageStandingDisplay; readonly signature?: MessageSignature } {
  const standing = quoteCardStanding(quote, roster);
  if (quote.signature) {
    return {
      display: resolveMessageStandingDisplay({
        message: { createdBy: quote.author.createdBy, signature: quote.signature },
        roster,
      }),
      signature: quote.signature,
    };
  }
  const effectiveStanding: MessageStanding = standing === "not_found" ? "unsigned" : standing;
  return {
    display: {
      visible: true,
      baseStanding: effectiveStanding,
      effectiveStanding,
      rosterKey: quote.signer
        ? {
            fingerprint: "",
            person: quote.signer.person,
            github: [...quote.signer.github],
            role: quote.signer.role,
            publicKey: "",
            pinnedAt: quote.sentAt,
            manuallyPinned: true,
          }
        : null,
      isUnknownKey: false,
      keyRemovedLater: quote.signer?.keyRemovedLater === true,
      multiplePeopleInRoster: false,
      macComparison: null,
      localCheck: null,
      override: null,
      replaces: null,
    },
  };
}

export function QuoteCard({
  record,
  copyMarkdown,
  senderLabel,
}: {
  readonly record: QuoteContextRecord;
  readonly copyMarkdown?: string | undefined;
  readonly senderLabel?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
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

  const quote =
    record.quote ?? query.data ?? buildFallbackQuote(record, ctx.activeThreadEnvironmentId);
  const attestedEnvironment = useEnvironment(
    quote && quote.found === "original" && quote.attestedBy ? quote.attestedBy : null,
  );
  const sourceEnvironment = useEnvironment(
    quote && quote.found === "original" ? quote.source.environmentId : null,
  );

  if (!quote) {
    return (
      <div
        data-markdown-copy={copyMarkdown}
        data-quote-card="loading"
        className="rounded-xl border border-border/70 bg-background/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          <QuoteIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{record.label}</span>
        </span>
      </div>
    );
  }

  if (quote.found === "not_found") {
    const missingId = quote.claimed?.messageId ?? record.label;
    return (
      <div
        data-markdown-copy={copyMarkdown}
        data-quote-card="not_found"
        className="space-y-1.5 rounded-xl border border-warning/40 bg-warning/8 px-3 py-2.5 text-xs"
      >
        <div className="flex items-center gap-1.5 font-medium text-warning-foreground">
          <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>
            <T>
              Quote cannot be found for message <Var>{missingId}</Var>
            </T>
          </span>
        </div>
        {quote.text ? (
          <div className="space-y-0.5 text-foreground">
            <div className="text-muted-foreground text-2xs">
              {senderLabel ? gt`${{ sender: senderLabel }}’s words` : gt`Quoted words`}
            </div>
            <div className="whitespace-pre-wrap wrap-break-word">{quote.text}</div>
          </div>
        ) : null}
      </div>
    );
  }

  const rawStanding = quoteCardStanding(quote, roster);
  const standing: MessageStanding = rawStanding === "not_found" ? "unsigned" : rawStanding;
  const authorName =
    quote.signer?.person ?? (quote.author.createdBy === "agent" ? gt`Agent` : gt`Unsigned`);

  const canOpenOriginal =
    quote.found === "original" &&
    quote.source.threadId.length > 0 &&
    (quote.source.environmentId === ctx.activeThreadEnvironmentId || sourceEnvironment !== null);

  const openOriginal = () => {
    if (quote.found !== "original" || quote.source.threadId.length === 0) return;
    ctx.onOpenThread(quote.source.threadId, quote.source.environmentId);
  };

  const primaryAnswer = quote.answers?.[0];
  const answerMismatch = quote.answers?.some((answer) => answer.hashMatches === false) === true;
  const answerUnsigned =
    quote.answers?.some((answer) => answer.covered && answer.hashMatches === undefined) === true;

  const wordsLong = isLongText(quote.text, LONG_WORDS_CHARS, LONG_WORDS_LINES);
  const answersLong =
    primaryAnswer !== undefined &&
    isLongText(primaryAnswer.text, LONG_ANSWERS_CHARS, LONG_ANSWERS_LINES);

  const override = quote.overridden;
  const isOverridden = override !== undefined;
  const carriedText = quote.found === "original" ? quote.carriedText : undefined;
  const carriedDiffers = carriedText !== undefined && carriedText !== quote.text;
  const laterFromSigner = quote.laterFromSigner;
  const attestedByLabel =
    quote.found === "original" && quote.attestedBy
      ? (attestedEnvironment?.label ?? quote.attestedBy)
      : null;

  const { display: proofDisplay, signature: proofSignature } = buildQuoteProofDisplay(
    quote,
    roster,
  );
  const quoteProblem =
    proofSignature?.verdict.is === "bad"
      ? m(signatureProblemMessage(proofSignature.verdict.why, proofDisplay.rosterKey, locale))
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
    if (answerUnsigned) {
      return (
        <SharedTooltipTrigger
          render={
            <Badge variant="secondary" size="sm">
              <T>Answered text not signed</T>
            </Badge>
          }
          label={gt`The signature covers only the answered message id`}
        />
      );
    }
    if (quote.found === "carried") {
      return (
        <SharedTooltipTrigger
          render={
            <Badge variant="secondary" size="sm">
              <T>Original not reachable</T>
            </Badge>
          }
          label={gt`The signature is valid, but the original server did not answer.`}
        />
      );
    }
    if (attestedByLabel) {
      return (
        <Badge variant="secondary" size="sm">
          <T>
            According to <Var>{attestedByLabel}</Var>
          </T>
        </Badge>
      );
    }
    return null;
  })();

  return (
    <div
      data-markdown-copy={copyMarkdown}
      data-quote-card={quote.found}
      data-quote-standing={standing}
      className={cn(
        "space-y-2 rounded-xl border bg-background/70 px-3 py-2.5 text-left text-xs text-foreground",
        standing === "person"
          ? "border-border border-s-2 border-s-primary/70"
          : standing === "unsigned"
            ? "border-border/70 border-dashed"
            : "border-border/70",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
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
              messageRef={quote.source.threadId.length > 0 ? quote.source : null}
              text={quote.text}
              createdAt={quote.sentAt}
              signature={proofSignature}
              roster={roster}
              timestampFormat={ctx.timestampFormat}
              answersPreview={primaryAnswer?.text}
              onOpenMessageRef={(ref) => ctx.onOpenThread(ref.threadId, ref.environmentId)}
            />
          </PopoverPopup>
        </Popover>

        {canOpenOriginal ? (
          <button
            type="button"
            onClick={openOriginal}
            className="inline-flex min-w-0 max-w-44 cursor-pointer items-center gap-1 truncate text-muted-foreground hover:text-foreground hover:underline"
          >
            <span className="truncate">
              <T>Original</T>
            </span>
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

      {quoteProblem ? <div className="text-destructive font-medium">{quoteProblem}</div> : null}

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
              onClick={() => setAnswersExpanded((value) => !value)}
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
          onClick={() => setWordsExpanded((value) => !value)}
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
        <div className="flex items-baseline gap-2 border-t border-border/60 pt-1.5">
          <span className="shrink-0 text-muted-foreground">
            <T>Reason</T>
          </span>
          <span className="min-w-0 text-foreground">{override.reason}</span>
        </div>
      ) : null}

      {override?.how === "replaced" ? (
        <div className="flex items-baseline gap-2 border-t border-border/60 pt-1.5">
          <span className="shrink-0 text-muted-foreground">
            <T>Replaced by</T>
          </span>
          <button
            type="button"
            onClick={() => ctx.onOpenThread(override.by.threadId, override.by.environmentId)}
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

      {carriedDiffers && carriedText ? (
        <div className="space-y-1.5 border-t border-border/60 pt-1.5">
          {compareOpen ? (
            <div className="space-y-1 rounded-md bg-muted/50 px-2.5 py-2">
              <div className="text-muted-foreground text-2xs">
                {senderLabel ? gt`${{ sender: senderLabel }} sent` : gt`Passed on as`}
              </div>
              <div className="whitespace-pre-wrap wrap-break-word text-foreground">
                {renderSimpleDiff(quote.text, carriedText)}
              </div>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => setCompareOpen((value) => !value)}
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
        <div className="border-t border-border/60 pt-1.5">
          <button
            type="button"
            onClick={openOriginal}
            className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
          >
            <span>
              {laterFromSigner.unsigned > 0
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
                  )}`}
            </span>
            <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
          </button>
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
  if (records.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {records.slice(0, 3).map((record) => {
        const quote = record.quote;
        const rawStanding = quote ? quoteCardStanding(quote, roster) : "unsigned";
        const standing: MessageStanding =
          rawStanding === "not_found" ? "bad_signature" : rawStanding;
        const chipName = quote
          ? quote.found === "not_found"
            ? gt`Not found`
            : (quote.signer?.person ??
              (quote.author.createdBy === "agent" ? gt`Agent` : gt`Unsigned`))
          : (parseQuoteRequestPreview(record.request).signers[0]?.replace(/^[^:]+:/, "") ??
            gt`Quote`);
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
