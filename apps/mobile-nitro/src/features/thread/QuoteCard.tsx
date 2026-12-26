import { useAtomValue } from "@effect/atom-react";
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
  MessageRef,
  MessageStanding,
  Quote,
  QuoteContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { currentFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { identityEnvironment } from "../../state/server.ts";
import { useEnvironmentRoster, useOffersSignedMessages } from "../../state/signedMessages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { openProofDetailsSheet, standingColor, standingSymbolName } from "./MessageStanding.tsx";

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
  const quote =
    props.record.quote ?? resolvedQuote ?? buildFallbackQuote(props.record, props.environmentId);

  if (!quote) {
    return (
      <View
        layout={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8 }}
        style={{ background: `${theme.userBubbleForeground}18`, cornerRadius: 10 }}
      >
        <Icon name="quote.bubble" size={13} color={theme.userBubbleForeground} />
        <Text fontSize={12} color={theme.userBubbleForeground} numberOfLines={1}>
          {props.record.label}
        </Text>
      </View>
    );
  }

  if (quote.found === "not_found") {
    const missingId = quote.claimed?.messageId ?? props.record.label;
    return (
      <View
        layout={{ padding: 10, gap: 6 }}
        style={{ background: `${theme.warning}20`, cornerRadius: 10 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="exclamationmark.triangle" size={13} color={theme.warning} />
          <Text fontSize={12} fontWeight="medium" color={theme.warning} layout={{ flex: 1 }}>
            {m(msg`Quote cannot be found for message ${{ id: missingId }}`)}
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

  const rawStanding = quoteCardStanding(quote, roster);
  const standing: MessageStanding = rawStanding === "not_found" ? "unsigned" : rawStanding;
  const authorName =
    quote.signer?.person ??
    (quote.author.createdBy === "agent" ? m(msg("Agent")) : m(msg("Unsigned")));
  const canOpenOriginal = quote.found === "original" && quote.source.threadId.length > 0;
  const primaryAnswer = quote.answers?.[0];
  const answerText = primaryAnswer?.text;
  const answerMismatched = quote.answers?.some((answer) => answer.hashMatches === false) === true;
  const answerUnsigned =
    quote.answers?.some((answer) => answer.covered && answer.hashMatches === undefined) === true;
  const carriedText = quote.found === "original" ? quote.carriedText : undefined;
  const carriedDiffers = carriedText !== undefined && carriedText !== quote.text;
  const attestedBy = quote.found === "original" ? quote.attestedBy : undefined;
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
        <Pressable
          onPress={() =>
            openProofDetailsSheet({
              display: standingDisplay,
              createdAt: quote.sentAt,
              signature: quote.signature,
              override: quote.overridden ?? null,
              answersPreview: answerText,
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

      {quote.overridden ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text fontSize={11} fontWeight="medium" color={theme.warning}>
            {quote.overridden.how === "replaced" ? m(msg("Replaced")) : m(msg("Withdrawn"))}
          </Text>
          {quote.overridden.reason ? (
            <Text fontSize={11} color={theme.secondary}>
              {quote.overridden.reason}
            </Text>
          ) : null}
          {quote.overridden.how === "replaced" && props.onOpenMessageRef ? (
            <Pressable onPress={() => props.onOpenMessageRef?.(quote.overridden!.by)}>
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
        color={quote.overridden ? theme.secondary : theme.userBubbleForeground}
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
          {comparing && carriedText ? (
            <View
              layout={{ padding: 8, gap: 2 }}
              style={{ background: `${theme.warning}18`, cornerRadius: 8 }}
            >
              <Text fontSize={11} fontWeight="medium" color={theme.warning}>
                {m(msg("Carried text differs from original"))}
              </Text>
              <Text fontSize={12} color={theme.userBubbleForeground}>
                {carriedText}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {laterCount > 0 && canOpenOriginal && props.onOpenMessageRef ? (
        <Pressable onPress={() => props.onOpenMessageRef?.(quote.source)}>
          <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
            {m(
              msg`${plural(
                { count: laterCount },
                {
                  one: part`${{ count: laterCount }} later message from this person`,
                  other: part`${{ count: laterCount }} later messages from this person`,
                },
              )}`,
            )}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
