import { useAtomValue } from "@effect/atom-react";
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
  MessageRef,
  MessageStanding,
  Quote,
  QuoteContextRecord,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { currentFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { identityEnvironment } from "../../state/server.ts";
import {
  useEnvironmentOverrides,
  useEnvironmentRoster,
  useOffersSignedMessages,
} from "../../state/signedMessages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  openProofDetailsSheet,
  overrideRecordSummary,
  standingColor,
  standingSymbolName,
} from "./MessageStanding.tsx";

const LONG_WORDS_CHARS = 320;
const LONG_WORDS_LINES = 5;
const LONG_ANSWERS_CHARS = 180;
const LONG_ANSWERS_LINES = 3;

const noQuoteResultAtom = Atom.make(AsyncResult.initial<Quote>()).pipe(
  Atom.withLabel("nitro:signed-messages:quote:none"),
);

function isLongText(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  return text.split(/\r?\n/).length > maxLines;
}

export function QuoteCard(props: {
  readonly environmentId: EnvironmentId;
  readonly record: QuoteContextRecord;
  readonly senderLabel?: string | undefined;
  readonly onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = currentFormattingLocale();
  const offersSignedMessages = useOffersSignedMessages(props.environmentId);
  const roster = useEnvironmentRoster(props.environmentId);

  const [wordsExpanded, setWordsExpanded] = useState(false);
  const [answerExpanded, setAnswerExpanded] = useState(false);
  const [comparing, setComparing] = useState(false);

  const resolvedResult = useAtomValue(
    props.record.quote === undefined && offersSignedMessages
      ? identityEnvironment.resolveQuote({
          environmentId: props.environmentId,
          input: { request: props.record.request },
        })
      : noQuoteResultAtom,
  );
  const resolvedQuote = AsyncResult.getOrElse(resolvedResult, () => null);
  const quote = props.record.quote ?? resolvedQuote;
  const sourceOverrides = useEnvironmentOverrides(
    quote && quote.found !== "not_found" ? quote.source.environmentId : null,
  );

  if (!quote) {
    const words = uncheckedQuoteWords(props.record);
    return (
      <View
        layout={{ padding: 10, gap: 4 }}
        style={{ background: `${theme.userBubbleForeground}16`, cornerRadius: 10 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="quote.bubble" size={13} color={theme.secondary} />
          <Text fontSize={11} color={theme.secondary}>
            {m(msg("Not checked"))}
          </Text>
        </View>
        {words ? (
          <Text fontSize={13} lineHeight={18} color={theme.userBubbleForeground}>
            {words}
          </Text>
        ) : null}
      </View>
    );
  }

  if (quote.found === "not_found") {
    const missingId = quote.claimed?.messageId ?? props.record.label;
    const isTimeout = quote.reason === "timeout";
    return (
      <View
        layout={{ padding: 10, gap: 6 }}
        style={{ background: `${theme.warning}20`, cornerRadius: 10 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="exclamationmark.triangle" size={13} color={theme.warning} />
          <Text fontSize={12} fontWeight="medium" color={theme.warning} layout={{ flex: 1 }}>
            {isTimeout
              ? m(
                  msg`Could not reach the other machine in time to check message ${{ id: missingId }}`,
                )
              : m(msg`Quote cannot be found for message ${{ id: missingId }}`)}
          </Text>
        </View>
        {quote.text ? (
          <View layout={{ gap: 2 }}>
            <Text fontSize={11} color={theme.secondary}>
              {props.senderLabel
                ? m(msg`${{ sender: props.senderLabel }}’s words`)
                : m(msg("Quoted words"))}
            </Text>
            <Text fontSize={13} color={theme.userBubbleForeground}>
              {quote.text}
            </Text>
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
      ? m(msg("Agent"))
      : m(msg("Quote"))
    : standing === "bad_signature"
      ? m(msg("Bad signature"))
      : (quote.signer?.person ??
        (quote.author.createdBy === "agent" ? m(msg("Agent")) : m(msg("Unsigned"))));
  const canOpenOriginal = quote.found === "original" && quote.source.threadId.length > 0;
  const answersInfo = inspectQuoteAnswers(quote.answers);
  const answerText = answersInfo.primaryAnswer?.text;
  const answerMismatched = answersInfo.hasMismatch;
  const answerUnsigned = answersInfo.hasUncovered || answersInfo.hasUncheckedHash;
  const carriedText = quote.found === "original" ? quote.carriedText : undefined;
  const carriedDiffers = carriedText !== undefined && carriedText !== quote.text;
  const attestedBy = quote.found === "original" ? quote.attestedBy : undefined;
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
    <View
      layout={{ padding: 10, gap: 6 }}
      style={{ background: `${theme.userBubbleForeground}16`, cornerRadius: 10 }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "wrap",
        }}
      >
        {showProof ? (
          <Pressable
            onPress={() =>
              openProofDetailsSheet({
                display: standingDisplay,
                createdAt: quote.sentAt,
                signature: quote.signature,
                override: effectiveOverride,
                answersPreview: answerText,
                removedKey: quoteRemovedKey,
                onOpenMessageRef: props.onOpenMessageRef,
              })
            }
            layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            <Icon
              name={standingSymbolName(standing)}
              size={13}
              color={standingColor(standing, theme)}
            />
            <Text fontSize={12} fontWeight="semibold" color={theme.userBubbleForeground}>
              {authorName}
            </Text>
            {attestedBy ? (
              <Text fontSize={11} color={theme.secondary}>
                {m(msg`According to ${{ machine: attestedBy }}`)}
              </Text>
            ) : null}
          </Pressable>
        ) : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="quote.bubble" size={13} color={theme.secondary} />
            <Text fontSize={11} color={theme.secondary}>
              {authorName}
            </Text>
          </View>
        )}
        {canOpenOriginal && props.onOpenMessageRef ? (
          <Pressable onPress={() => props.onOpenMessageRef?.(quote.source)}>
            <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
              {m(msg("Original"))}
            </Text>
          </Pressable>
        ) : quote.found === "carried" ? (
          <Text fontSize={11} color={theme.secondary}>
            {m(msg("Original not reachable"))}
          </Text>
        ) : null}
      </View>

      {quoteProblem ? (
        <Text fontSize={11} fontWeight="medium" color={theme.danger}>
          {quoteProblem}
        </Text>
      ) : null}

      {effectiveOverride ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text fontSize={11} fontWeight="medium" color={theme.warning}>
            {effectiveOverride.how === "replaced" ? m(msg("Replaced")) : m(msg("Withdrawn"))}
          </Text>
          {effectiveOverride.reason ? (
            <Text fontSize={11} color={theme.secondary}>
              {effectiveOverride.reason}
            </Text>
          ) : null}
          {effectiveOverride.how === "replaced" &&
          effectiveOverride.by &&
          props.onOpenMessageRef ? (
            <Pressable onPress={() => props.onOpenMessageRef?.(effectiveOverride.by!)}>
              <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
                {m(msg("See replacement"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {answerMismatched ? (
        <Text fontSize={11} fontWeight="medium" color={theme.warning}>
          {m(msg("Answered a different text"))}
        </Text>
      ) : answerUnsigned ? (
        <Text fontSize={11} color={theme.secondary}>
          {m(msg("Answered text not signed"))}
        </Text>
      ) : null}

      {displayAnswer ? (
        <View layout={{ gap: 2, paddingLeft: 8 }}>
          <Text fontSize={11} color={theme.secondary}>
            {displayAnswer}
          </Text>
          {longAnswer ? (
            <Pressable onPress={() => setAnswerExpanded((v) => !v)}>
              <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
                {answerExpanded ? m(msg("Show less")) : m(msg("Show more"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <Text
        fontSize={13}
        lineHeight={18}
        color={effectiveOverride ? theme.secondary : theme.userBubbleForeground}
      >
        {quote.focus && displayText.includes(quote.focus)
          ? displayText.replace(quote.focus, `«${quote.focus}»`)
          : displayText}
      </Text>

      {longWords ? (
        <Pressable onPress={() => setWordsExpanded((v) => !v)}>
          <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
            {wordsExpanded ? m(msg("Show less")) : m(msg("Show more"))}
          </Text>
        </Pressable>
      ) : null}

      {carriedDiffers ? (
        <View layout={{ gap: 4 }}>
          <Pressable onPress={() => setComparing((v) => !v)}>
            <Text fontSize={11} fontWeight="medium" color={theme.warning}>
              {comparing ? m(msg("Hide comparison")) : m(msg("Compare"))}
            </Text>
          </Pressable>
          {comparing && carriedText !== undefined ? (
            <View
              layout={{ padding: 8, gap: 2 }}
              style={{ background: `${theme.warning}18`, cornerRadius: 8 }}
            >
              <Text fontSize={11} fontWeight="medium" color={theme.warning}>
                {m(msg("Carried text differs from original"))}
              </Text>
              {carriedText.length === 0 ? (
                <Text fontSize={12} color={theme.secondary}>
                  {m(msg("Carried text was empty."))}
                </Text>
              ) : (
                <Text fontSize={12} color={theme.userBubbleForeground}>
                  {diffQuotedWords(quote.text, carriedText)
                    .map((segment) =>
                      segment.kind === "removed"
                        ? `[-${segment.text}]`
                        : segment.kind === "added"
                          ? `[+${segment.text}]`
                          : segment.text,
                    )
                    .join("")}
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
                ? m(
                    msg`${plural(
                      { count: laterCount },
                      {
                        one: part`${{ count: laterCount }} later message from this person (none signed)`,
                        other: part`${{ count: laterCount }} later messages from this person (none signed)`,
                      },
                    )}`,
                  )
                : m(
                    msg`${plural(
                      { count: laterCount },
                      {
                        one: part`${{ count: laterCount }} later message from this person`,
                        other: part`${{ count: laterCount }} later messages from this person`,
                      },
                    )}`,
                  );
            return canOpenOriginal && props.onOpenMessageRef ? (
              <Pressable onPress={() => props.onOpenMessageRef?.(quote.source)}>
                <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
                  {laterLabel}
                </Text>
              </Pressable>
            ) : (
              <Text fontSize={11} color={theme.secondary}>
                {laterLabel}
              </Text>
            );
          })()
        : null}
    </View>
  );
}
