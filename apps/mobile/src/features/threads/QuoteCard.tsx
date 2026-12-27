import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  diffQuotedWords,
  findOverrideForMessage,
  inspectQuoteAnswers,
  resolveQuoteProofDisplay,
  signatureProblemMessage,
  uncheckedQuoteWords,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  EnvironmentId,
  IdentityRosterSnapshot,
  MessageStanding,
  Quote,
  QuoteContextRecord,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, Text as RNText, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { identityEnvironment } from "../../state/server";
import {
  useEnvironmentOverrides,
  useEnvironmentRoster,
  useOffersSignedMessages,
} from "../../state/signedMessages";
import {
  overrideRecordSummary,
  ProofDetailsSheet,
  StandingMarkSymbol,
} from "./MessageStandingMark";
import { useOpenThreadLink } from "./useOpenThreadLink";

const LONG_WORDS_CHARS = 320;
const LONG_WORDS_LINES = 5;
const LONG_ANSWERS_CHARS = 180;
const LONG_ANSWERS_LINES = 3;

function isLongText(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  return text.split(/\r?\n/).length > maxLines;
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
  viaEnvironmentId,
  record,
  senderLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly record: QuoteContextRecord;
  readonly senderLabel?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const openThreadLink = useOpenThreadLink(viaEnvironmentId ?? environmentId);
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

  const quote: Quote | null = record.quote ?? resolvedQuery.data ?? null;
  const sourceOverrides = useEnvironmentOverrides(
    quote && quote.found !== "not_found" ? quote.source.environmentId : null,
  );

  if (!quote) {
    const words = uncheckedQuoteWords(record);
    return (
      <View className="mt-2 gap-1 rounded-xl bg-user-bubble-foreground/10 px-2.5 py-2">
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name="quote.bubble"
            size={13}
            tintColorClassName="accent-user-bubble-foreground-muted"
          />
          <Text className="text-[11px] text-user-bubble-foreground-muted">
            <T>Not checked</T>
          </Text>
        </View>
        {words ? (
          <Text className="text-xs leading-[17px] text-user-bubble-foreground">{words}</Text>
        ) : null}
      </View>
    );
  }

  if (quote.found === "not_found") {
    const missingId = quote.claimed?.messageId ?? record.label;
    const isTimeout = quote.reason === "timeout";
    return (
      <View className="mt-2 gap-1.5 rounded-xl border border-warning/35 bg-warning/10 px-2.5 py-2">
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name="exclamationmark.triangle"
            size={13}
            tintColorClassName="accent-warning"
          />
          <Text className="flex-1 font-t3-medium text-xs text-warning">
            {isTimeout ? (
              <T>
                Could not reach the other machine in time to check message <Var>{missingId}</Var>
              </T>
            ) : (
              <T>
                Quote cannot be found for message <Var>{missingId}</Var>
              </T>
            )}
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

  const liveOverride = sourceOverrides
    ? findOverrideForMessage(sourceOverrides.overrides, quote.source)
    : null;
  const effectiveOverride = quote.overridden ?? overrideRecordSummary(liveOverride);
  const { display: standingDisplay, removedKey: quoteRemovedKey } = resolveQuoteProofDisplay(
    quote,
    roster,
    { liveOverride },
  );
  const standing: MessageStanding = standingDisplay.effectiveStanding;
  const showProof = standingDisplay.visible;
  const authorName = !showProof
    ? quote.author.createdBy === "agent"
      ? gt`Agent`
      : gt`Quote`
    : standing === "bad_signature"
      ? gt`Bad signature`
      : (quote.signer?.person ?? (quote.author.createdBy === "agent" ? gt`Agent` : gt`Unsigned`));

  const canOpenOriginal = quote.found === "original" && quote.source.threadId.length > 0;
  const answersInfo = inspectQuoteAnswers(quote.answers);
  const answerText = answersInfo.primaryAnswer?.text;
  const answerMismatched = answersInfo.hasMismatch;
  const answerUnsigned = answersInfo.hasUncovered || answersInfo.hasUncheckedHash;
  const carriedText = quote.found === "original" ? quote.carriedText : undefined;
  const carriedDiffers = carriedText !== undefined && carriedText !== quote.text;
  const attestedBy = quote.found === "original" ? quote.attestedBy : undefined;
  const isOverridden = effectiveOverride !== null;
  const longWords = isLongText(quote.text, LONG_WORDS_CHARS, LONG_WORDS_LINES);
  const longAnswer = answerText
    ? isLongText(answerText, LONG_ANSWERS_CHARS, LONG_ANSWERS_LINES)
    : false;
  const laterCount = quote.laterFromSigner.signed + quote.laterFromSigner.unsigned;
  const laterSignedCount = quote.laterFromSigner.signed;

  const quoteProblem = !showProof
    ? null
    : quote.signature?.verdict.is === "bad"
      ? m(signatureProblemMessage(quote.signature.verdict.why, quoteRemovedKey, locale))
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
          {showProof ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Quote proof details for ${{ author: authorName }}`}
              onPress={() => setSheetOpen(true)}
              className="flex-row items-center gap-1.5"
            >
              <StandingMarkSymbol standing={standing} size={13} />
              <Text className="font-t3-medium text-xs text-user-bubble-foreground">
                {authorName}
              </Text>
              {attestedBy ? (
                <Text className="text-[11px] text-user-bubble-foreground-muted">
                  <T>
                    According to <Var>{attestedBy}</Var>
                  </T>
                </Text>
              ) : null}
            </Pressable>
          ) : (
            <View className="flex-row items-center gap-1.5">
              <SymbolView
                name="quote.bubble"
                size={13}
                tintColorClassName="accent-user-bubble-foreground-muted"
              />
              <Text className="text-[11px] text-user-bubble-foreground-muted">{authorName}</Text>
            </View>
          )}
          {canOpenOriginal ? (
            <Pressable
              accessibilityRole="link"
              onPress={() =>
                openThreadLink(
                  scopeThreadRef(quote.source.environmentId, quote.source.threadId),
                  null,
                  quote.source.messageId,
                )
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

        {effectiveOverride ? (
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="font-t3-medium text-[11px] text-warning">
              {effectiveOverride.how === "replaced" ? <T>Replaced</T> : <T>Withdrawn</T>}
            </Text>
            {effectiveOverride.reason ? (
              <Text className="text-[11px] text-user-bubble-foreground-muted">
                {effectiveOverride.reason}
              </Text>
            ) : null}
            {effectiveOverride.how === "replaced" && effectiveOverride.by ? (
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  openThreadLink(
                    scopeThreadRef(
                      effectiveOverride.by!.environmentId,
                      effectiveOverride.by!.threadId,
                    ),
                    null,
                    effectiveOverride.by!.messageId,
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
            {comparing && carriedText !== undefined ? (
              <View className="gap-0.5 rounded-lg bg-warning/10 px-2 py-1.5">
                <Text className="text-[11px] font-t3-medium text-warning">
                  <T>Carried text differs from original</T>
                </Text>
                {carriedText.length === 0 ? (
                  <Text className="text-xs italic text-user-bubble-foreground-muted">
                    <T>Carried text was empty.</T>
                  </Text>
                ) : (
                  <Text className="text-xs text-user-bubble-foreground">
                    {(() => {
                      let offset = 0;
                      return diffQuotedWords(quote.text, carriedText).map((segment) => {
                        const start = offset;
                        offset += segment.text.length;
                        if (segment.kind === "removed") {
                          return (
                            <RNText
                              key={`${start}:r`}
                              className="text-user-bubble-foreground-muted line-through"
                            >
                              {segment.text}
                            </RNText>
                          );
                        }
                        if (segment.kind === "added") {
                          return (
                            <RNText key={`${start}:a`} className="bg-warning/25 underline">
                              {segment.text}
                            </RNText>
                          );
                        }
                        return segment.text;
                      });
                    })()}
                  </Text>
                )}
              </View>
            ) : null}
          </View>
        ) : null}

        {laterCount > 0
          ? (() => {
              const laterLabel =
                laterSignedCount === 0
                  ? gt`${plural(
                      { count: laterCount },
                      {
                        one: part`${{ count: laterCount }} later message from this person (none signed)`,
                        other: part`${{ count: laterCount }} later messages from this person (none signed)`,
                      },
                    )}`
                  : gt`${plural(
                      { count: laterCount },
                      {
                        one: part`${{ count: laterCount }} later message from this person`,
                        other: part`${{ count: laterCount }} later messages from this person`,
                      },
                    )}`;
              return canOpenOriginal ? (
                <Pressable
                  accessibilityRole="link"
                  onPress={() =>
                    openThreadLink(
                      scopeThreadRef(quote.source.environmentId, quote.source.threadId),
                      null,
                      quote.source.messageId,
                    )
                  }
                >
                  <Text className="font-t3-medium text-[11px] text-user-bubble-foreground-muted underline">
                    {laterLabel}
                  </Text>
                </Pressable>
              ) : (
                <Text className="text-[11px] text-user-bubble-foreground-muted">{laterLabel}</Text>
              );
            })()
          : null}
      </View>

      {showProof && sheetOpen ? (
        <ProofDetailsSheet
          environmentId={environmentId}
          display={standingDisplay}
          createdAt={quote.sentAt}
          signature={quote.signature}
          override={effectiveOverride}
          answersPreview={answerText}
          removedKey={quoteRemovedKey}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
    </>
  );
}

export function FoldedQuoteChips({
  records,
  roster,
}: {
  readonly records: ReadonlyArray<QuoteContextRecord>;
  readonly roster?: IdentityRosterSnapshot | null | undefined;
}) {
  const gt = useGT();
  if (records.length === 0) return null;
  if (roster !== undefined && (roster === null || roster.keys.length === 0)) return null;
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
