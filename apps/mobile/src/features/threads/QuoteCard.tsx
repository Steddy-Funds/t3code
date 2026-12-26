import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  findRosterKey,
  parseQuoteRequestPreview,
  quoteCardStanding,
  resolveMessageStandingDisplay,
  signatureProblemMessage,
  type MessageStandingDisplay,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  EnvironmentId,
  MessageId,
  MessageStanding,
  Quote,
  QuoteContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, Text as RNText, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { identityEnvironment } from "../../state/server";
import { useEnvironmentRoster, useOffersSignedMessages } from "../../state/signedMessages";
import { ProofDetailsSheet, StandingMarkSymbol } from "./MessageStandingMark";
import { useOpenThreadLink } from "./useOpenThreadLink";

const LONG_WORDS_CHARS = 320;
const LONG_WORDS_LINES = 5;
const LONG_ANSWERS_CHARS = 180;
const LONG_ANSWERS_LINES = 3;

function isLongText(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  return text.split(/\r?\n/).length > maxLines;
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
            github: [signerName],
            role: "person" as const,
          },
        }
      : {}),
    sentAt: preview.date ?? "",
    ...(preview.focus ? { focus: preview.focus } : {}),
    laterFromSigner: { signed: 0, unsigned: 0 },
  };
}

function FocusedQuoteText({
  words,
  focus,
  overridden,
}: {
  readonly words: string;
  readonly focus?: string | undefined;
  readonly overridden?: boolean | undefined;
}) {
  const idx = focus ? words.indexOf(focus) : -1;
  return (
    <Text
      className={
        overridden
          ? "text-xs leading-[17px] text-user-bubble-foreground/70 line-through"
          : "text-xs leading-[17px] text-user-bubble-foreground"
      }
    >
      {idx >= 0 && focus ? (
        <>
          {words.slice(0, idx)}
          <RNText className="bg-warning/25">{focus}</RNText>
          {words.slice(idx + focus.length)}
        </>
      ) : (
        words
      )}
    </Text>
  );
}

export function QuoteCard({
  environmentId,
  record,
  senderLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly record: QuoteContextRecord;
  readonly senderLabel?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const openThreadLink = useOpenThreadLink(environmentId);
  const offersSignedMessages = useOffersSignedMessages(environmentId);
  const roster = useEnvironmentRoster(environmentId);

  const [wordsExpanded, setWordsExpanded] = useState(false);
  const [answerExpanded, setAnswerExpanded] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const shouldQuery = record.quote === undefined && offersSignedMessages;
  const resolvedQuery = useEnvironmentQuery(
    shouldQuery
      ? identityEnvironment.resolveQuote({
          environmentId,
          input: { request: record.request },
        })
      : null,
  );

  const quote: Quote | null =
    record.quote ?? resolvedQuery.data ?? buildFallbackQuote(record, environmentId);

  if (!quote) {
    return (
      <View className="mt-2 flex-row items-center gap-1.5 rounded-xl bg-user-bubble-foreground/10 px-2.5 py-2">
        <SymbolView
          name="quote.bubble"
          size={13}
          tintColorClassName="accent-user-bubble-foreground-muted"
        />
        <Text className="flex-1 text-xs text-user-bubble-foreground-muted" numberOfLines={1}>
          {record.label}
        </Text>
      </View>
    );
  }

  if (quote.found === "not_found") {
    const missingId = quote.claimed?.messageId ?? record.label;
    return (
      <View className="mt-2 gap-1.5 rounded-xl border border-warning/35 bg-warning/10 px-2.5 py-2">
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name="exclamationmark.triangle"
            size={13}
            tintColorClassName="accent-warning"
          />
          <Text className="flex-1 font-t3-medium text-xs text-warning">
            <T>
              Quote cannot be found for message <Var>{missingId}</Var>
            </T>
          </Text>
        </View>
        {quote.text ? (
          <View className="gap-0.5">
            <Text className="text-[11px] text-user-bubble-foreground-muted">
              {senderLabel ? gt`${{ sender: senderLabel }}’s words` : gt`Quoted words`}
            </Text>
            <Text className="text-xs text-user-bubble-foreground">{quote.text}</Text>
          </View>
        ) : null}
      </View>
    );
  }

  const rawStanding = quoteCardStanding(quote, roster);
  const standing: MessageStanding = rawStanding === "not_found" ? "unsigned" : rawStanding;
  const authorName =
    quote.signer?.person ?? (quote.author.createdBy === "agent" ? gt`Agent` : gt`Unsigned`);

  const canOpenOriginal = quote.found === "original" && quote.source.threadId.length > 0;
  const primaryAnswer = quote.answers?.[0];
  const answerText = primaryAnswer?.text;
  const answerMismatched = quote.answers?.some((answer) => answer.hashMatches === false) === true;
  const answerUnsigned =
    quote.answers?.some((answer) => answer.covered && answer.hashMatches === undefined) === true;
  const carriedText = quote.found === "original" ? quote.carriedText : undefined;
  const carriedDiffers = carriedText !== undefined && carriedText !== quote.text;
  const attestedBy = quote.found === "original" ? quote.attestedBy : undefined;
  const isOverridden = quote.overridden !== undefined;
  const longWords = isLongText(quote.text, LONG_WORDS_CHARS, LONG_WORDS_LINES);
  const longAnswer = answerText
    ? isLongText(answerText, LONG_ANSWERS_CHARS, LONG_ANSWERS_LINES)
    : false;
  const laterCount = quote.laterFromSigner.signed + quote.laterFromSigner.unsigned;

  const rosterKey = findRosterKey(roster, quote.signature?.fingerprint);
  const standingDisplay: MessageStandingDisplay = quote.signature
    ? resolveMessageStandingDisplay({
        message: { createdBy: quote.author.createdBy, signature: quote.signature },
        roster,
      })
    : {
        visible: true,
        baseStanding: standing,
        effectiveStanding: standing,
        rosterKey:
          rosterKey ??
          (quote.signer
            ? {
                fingerprint: "",
                person: quote.signer.person,
                github: [...quote.signer.github],
                role: quote.signer.role,
                publicKey: "",
                pinnedAt: quote.sentAt,
                manuallyPinned: true,
              }
            : null),
        isUnknownKey: false,
        keyRemovedLater: quote.signer?.keyRemovedLater === true,
        multiplePeopleInRoster: false,
        macComparison: null,
        localCheck: null,
        override: null,
        replaces: null,
      };

  const quoteProblem =
    quote.signature?.verdict.is === "bad"
      ? m(signatureProblemMessage(quote.signature.verdict.why, standingDisplay.rosterKey, locale))
      : null;

  const displayText =
    longWords && !wordsExpanded ? `${quote.text.slice(0, LONG_WORDS_CHARS)}…` : quote.text;
  const displayAnswer =
    answerText && longAnswer && !answerExpanded
      ? `${answerText.slice(0, LONG_ANSWERS_CHARS)}…`
      : answerText;

  return (
    <>
      <View className="mt-2 gap-1.5 rounded-xl bg-user-bubble-foreground/10 px-2.5 py-2">
        <View className="flex-row flex-wrap items-center justify-between gap-1.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Quote proof details for ${{ author: authorName }}`}
            onPress={() => setSheetOpen(true)}
            className="flex-row items-center gap-1.5"
          >
            <StandingMarkSymbol standing={standing} size={13} />
            <Text className="font-t3-medium text-xs text-user-bubble-foreground">{authorName}</Text>
            {attestedBy ? (
              <Text className="text-[11px] text-user-bubble-foreground-muted">
                <T>
                  According to <Var>{attestedBy}</Var>
                </T>
              </Text>
            ) : null}
          </Pressable>
          {canOpenOriginal ? (
            <Pressable
              accessibilityRole="link"
              onPress={() =>
                openThreadLink(scopeThreadRef(quote.source.environmentId, quote.source.threadId))
              }
            >
              <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted underline">
                <T>Original</T>
              </Text>
            </Pressable>
          ) : quote.found === "carried" ? (
            <Text className="text-[11px] text-user-bubble-foreground-muted">
              <T>Original not reachable</T>
            </Text>
          ) : null}
        </View>

        {quoteProblem ? (
          <Text className="font-t3-medium text-[11px] text-danger">{quoteProblem}</Text>
        ) : null}

        {quote.overridden ? (
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="font-t3-medium text-[11px] text-warning">
              {quote.overridden.how === "replaced" ? <T>Replaced</T> : <T>Withdrawn</T>}
            </Text>
            {quote.overridden.reason ? (
              <Text className="text-[11px] text-user-bubble-foreground-muted">
                {quote.overridden.reason}
              </Text>
            ) : null}
            {quote.overridden.how === "replaced" ? (
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  openThreadLink(
                    scopeThreadRef(
                      quote.overridden!.by.environmentId,
                      quote.overridden!.by.threadId,
                    ),
                  )
                }
              >
                <Text className="font-t3-medium text-[11px] text-user-bubble-foreground underline">
                  <T>See replacement</T>
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {answerMismatched ? (
          <Text className="font-t3-medium text-[11px] text-warning">
            <T>Answered a different text</T>
          </Text>
        ) : answerUnsigned ? (
          <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted">
            <T>Answered text not signed</T>
          </Text>
        ) : null}

        {displayAnswer ? (
          <View className="gap-0.5 border-l-2 border-user-bubble-foreground/25 pl-2">
            <Text className="text-[11px] text-user-bubble-foreground-muted">{displayAnswer}</Text>
            {longAnswer ? (
              <Pressable onPress={() => setAnswerExpanded((v) => !v)}>
                <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted underline">
                  {answerExpanded ? <T>Show less</T> : <T>Show more</T>}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <FocusedQuoteText words={displayText} focus={quote.focus} overridden={isOverridden} />

        {longWords ? (
          <Pressable onPress={() => setWordsExpanded((v) => !v)}>
            <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted underline">
              {wordsExpanded ? <T>Show less</T> : <T>Show more</T>}
            </Text>
          </Pressable>
        ) : null}

        {carriedDiffers ? (
          <View className="gap-1">
            <Pressable onPress={() => setComparing((v) => !v)}>
              <Text className="font-t3-medium text-[11px] text-warning underline">
                {comparing ? <T>Hide comparison</T> : <T>Compare</T>}
              </Text>
            </Pressable>
            {comparing && carriedText ? (
              <View className="gap-0.5 rounded-lg bg-warning/10 px-2 py-1.5">
                <Text className="text-[11px] font-t3-medium text-warning">
                  <T>Carried text differs from original</T>
                </Text>
                <Text className="text-xs text-user-bubble-foreground">{carriedText}</Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {laterCount > 0 && canOpenOriginal ? (
          <Pressable
            accessibilityRole="link"
            onPress={() =>
              openThreadLink(scopeThreadRef(quote.source.environmentId, quote.source.threadId))
            }
          >
            <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted underline">
              {gt`${plural(
                { count: laterCount },
                {
                  one: part`${{ count: laterCount }} later message from this person`,
                  other: part`${{ count: laterCount }} later messages from this person`,
                },
              )}`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {sheetOpen ? (
        <ProofDetailsSheet
          environmentId={environmentId}
          display={standingDisplay}
          createdAt={quote.sentAt}
          signature={quote.signature}
          override={quote.overridden ?? null}
          answersPreview={answerText}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
    </>
  );
}

export function FoldedQuoteChips({
  records,
}: {
  readonly records: ReadonlyArray<QuoteContextRecord>;
}) {
  const gt = useGT();
  if (records.length === 0) return null;
  const label = gt`${plural(
    { count: records.length },
    {
      one: part`${{ count: records.length }} quote`,
      other: part`${{ count: records.length }} quotes`,
    },
  )}`;
  return (
    <View className="rounded-md bg-user-bubble-foreground/15 px-1.5 py-0.5">
      <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted">{label}</Text>
    </View>
  );
}
