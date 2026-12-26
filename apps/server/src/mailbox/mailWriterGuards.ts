import type { MailCards, OpenMailQuestion } from "@t3tools/contracts";
import type {
  MailCardPreviewInput,
  MailQuestionSummaryInput,
} from "@t3tools/provider-core/server/textGeneration";
import { selectMailCardPreviews } from "@t3tools/provider-core/server/textGenerationPrompts";

import { scrubSecrets } from "../feedback/scrubFeedback.ts";

export interface MailLinkGuardState {
  readonly placeholderToTarget: ReadonlyMap<string, string>;
  readonly requiredBodyLinks: ReadonlySet<string>;
  readonly allowedLinks: ReadonlySet<string>;
  readonly allowedMoneyKeys: ReadonlySet<string>;
}

export interface PreparedMailForWriter {
  readonly title: string;
  readonly body: string;
  readonly questions: ReadonlyArray<MailQuestionSummaryInput>;
  readonly cardPreviews: ReadonlyArray<MailCardPreviewInput>;
  readonly allowedCardIds: ReadonlySet<string>;
  readonly guard: MailLinkGuardState;
}

const CODE_OR_LINK =
  /(^[ \t]{0,3}(?:```[\s\S]*?(?:^[ \t]{0,3}```[ \t]*$|$)|~~~[\s\S]*?(?:^[ \t]{0,3}~~~[ \t]*$|$))|(`+)[^`\n]*?\2)|\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))(\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|^([ \t]{0,3}\[[^\]\n]+\]:[ \t]*)(?:<([^>\n]+)>|([^\s<>]+))|<((?:https?|t3-thread|t3-context|mailto|file|card|link):[^<>\s]+)>|(?<![A-Za-z0-9_.-])((?:https?|t3-thread|t3-context|file):\/\/(?:[^\s<>()]|\([^\s<>()]*\))+|(?:mailto:|card:)[^\s<>()[\]]+|link:(?:card-|thread-)?\d+\b)/gmu;

const TRAILING_PUNCTUATION = /[.,;:!?'"`]+$/u;
const RESTORE_MD_LINK =
  /\]\(\s*(?:<(link:(?:card-|thread-)?\d+)>|(link:(?:card-|thread-)?\d+))(\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gu;
const RESTORE_BARE_PLACEHOLDER =
  /(?<![A-Za-z0-9_-])(link:(?:card-|thread-)?\d+)(?![A-Za-z0-9_-])/gu;
const PLACEHOLDER_TOKEN = /^link:(?:card-|thread-)?\d+$/u;

const isRequiredLinkTarget = (target: string): boolean =>
  /^(?:card:|t3-thread:\/\/|t3-context:\/\/)/iu.test(target);

const placeholderPrefixFor = (target: string): string => {
  if (/^card:/iu.test(target)) return "link:card-";
  if (/^(?:t3-thread|t3-context):\/\//iu.test(target)) return "link:thread-";
  return "link:";
};

const needsAngleBrackets = (target: string): boolean => {
  if (/[\s<>]/u.test(target)) return true;
  let depth = 0;
  for (const char of target) {
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
};

const splitTrailingPunctuation = (raw: string): readonly [string, string] => {
  let target = raw;
  let trailing = "";
  while (target.length > 0) {
    const match = TRAILING_PUNCTUATION.exec(target);
    if (match) {
      trailing = target.slice(match.index) + trailing;
      target = target.slice(0, match.index);
      continue;
    }
    if (target.endsWith("]") && !target.includes("[")) {
      trailing = `]${trailing}`;
      target = target.slice(0, -1);
      continue;
    }
    break;
  }
  return [target, trailing];
};

const replaceLinksInText = (
  text: string,
  register: (target: string) => string,
): { readonly text: string; readonly targets: ReadonlySet<string> } => {
  const targets = new Set<string>();
  const replaced = text.replace(
    CODE_OR_LINK,
    (
      whole,
      code: string | undefined,
      _ticks: string | undefined,
      mdBracketed: string | undefined,
      mdBare: string | undefined,
      mdTitle: string | undefined,
      refPrefix: string | undefined,
      refBracketed: string | undefined,
      refBare: string | undefined,
      autoTarget: string | undefined,
      bareUrl: string | undefined,
    ) => {
      if (code !== undefined) return whole;
      if (mdBracketed !== undefined || mdBare !== undefined) {
        const target = (mdBracketed ?? mdBare ?? "").trim();
        if (target.length === 0) return whole;
        targets.add(target);
        return `](${register(target)}${mdTitle ?? ""})`;
      }
      if (refPrefix !== undefined) {
        const target = (refBracketed ?? refBare ?? "").trim();
        if (target.length === 0) return whole;
        targets.add(target);
        return `${refPrefix}${register(target)}`;
      }
      if (autoTarget !== undefined) {
        const target = autoTarget.trim();
        if (target.length === 0 || PLACEHOLDER_TOKEN.test(target)) return whole;
        targets.add(target);
        return register(target);
      }
      if (bareUrl !== undefined) {
        if (PLACEHOLDER_TOKEN.test(bareUrl)) return whole;
        const [target, trailing] = splitTrailingPunctuation(bareUrl);
        if (target.length === 0) return whole;
        targets.add(target);
        return `${register(target)}${trailing}`;
      }
      return whole;
    },
  );
  return { text: replaced, targets };
};

export const restoreProtectedLinks = (
  text: string,
  placeholderToTarget: ReadonlyMap<string, string>,
): string => {
  if (placeholderToTarget.size === 0) return text;
  const restoredMd = text.replace(
    RESTORE_MD_LINK,
    (whole, bracketed: string | undefined, bare: string | undefined, title: string | undefined) => {
      const placeholder = bracketed ?? bare ?? "";
      const target = placeholderToTarget.get(placeholder);
      if (target === undefined) return whole;
      const formatted = needsAngleBrackets(target) ? `<${target}>` : target;
      return `](${formatted}${title ?? ""})`;
    },
  );
  return restoredMd.replace(RESTORE_BARE_PLACEHOLDER, (whole, placeholder: string) => {
    const target = placeholderToTarget.get(placeholder);
    return target ?? whole;
  });
};

const extractLinkTargets = (text: string): ReadonlySet<string> => {
  const targets = new Set<string>();
  for (const match of text.matchAll(CODE_OR_LINK)) {
    const [, code, , mdBracketed, mdBare, , refPrefix, refBracketed, refBare, autoTarget, bareUrl] =
      match;
    if (code !== undefined) continue;
    if (mdBracketed !== undefined || mdBare !== undefined) {
      const target = (mdBracketed ?? mdBare ?? "").trim();
      if (target.length > 0) targets.add(target);
      continue;
    }
    if (refPrefix !== undefined) {
      const target = (refBracketed ?? refBare ?? "").trim();
      if (target.length > 0) targets.add(target);
      continue;
    }
    if (autoTarget !== undefined) {
      const target = autoTarget.trim();
      if (target.length > 0) targets.add(target);
      continue;
    }
    if (bareUrl !== undefined) {
      const [target] = splitTrailingPunctuation(bareUrl);
      if (target.length > 0) targets.add(target);
    }
  }
  return targets;
};

const NUMBER_PART = String.raw`(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)`;
const MAG_PART = String.raw`(?:[ \t]*(?:thousand|million|billion|trillion)\b|(?:mn|bn|MM|[kKmMbBtT])\b)`;
const PREFIX_SYMBOL = String.raw`(?:(?<![A-Za-z])(?:US|CA|AU|NZ|HK|MX|S|C|A|R)\$|[$€£¥₹₩₪])`;
const ISO_CODES =
  "USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|INR|CNY|RMB|HKD|SGD|SEK|NOK|DKK|MXN|BRL|ZAR|PLN|CZK|ILS|KRW|TWD|THB|AED|SAR|USDC|USDT|BTC|ETH";
const CASE_INSENSITIVE_ISO_CODES = new Set(["USD", "EUR", "GBP"]);
const MONEY_WORDS =
  "dollars?|bucks?|cents?|euros?|pounds?|pence|yen|rupees?|francs?|pesos?|shekels?|kron(?:a|or|e|er)|yuan|renminbi";
const NON_MONEY_FOLLOWING_UNIT = String.raw`(?![ \t]*(?:%|ms\b|s\b|sec(?:ond)?s?\b|min(?:ute)?s?\b|hrs?\b|hours?\b|days?\b|weeks?\b|months?\b|years?\b|kb\b|mb\b|gb\b|tb\b))`;

const MONEY_PATTERN = new RegExp(
  [
    // Prefix currency symbol: $420, CA$1,200.50, $400–500, $420 CAD
    String.raw`(?<pSym>${PREFIX_SYMBOL})[ \t]*(?<pNum1>${NUMBER_PART})(?<pMag1>${MAG_PART})?(?:[-–](?<pNum2>${NUMBER_PART})(?<pMag2>${MAG_PART})?${NON_MONEY_FOLLOWING_UNIT})?(?:[ \t]+(?<pIso>${ISO_CODES})\b)?`,
    // Prefix ISO code: USD 420, EUR 1,200.50, CAD 400–500
    String.raw`(?<![A-Za-z])(?<cIso>${ISO_CODES})[ \t]+(?<cNum1>${NUMBER_PART})(?<cMag1>${MAG_PART})?(?:[-–](?<cNum2>${NUMBER_PART})(?<cMag2>${MAG_PART})?${NON_MONEY_FOLLOWING_UNIT})?`,
    // Number followed by currency symbol, ISO code, or money word: 420 USD, 50 cents, 420-dollar, 420€
    // oxlint-disable-next-line t3code/no-em-dash-copy -- Matches dash ranges in agent text, not product copy.
    String.raw`(?<![A-Za-z0-9_.,])(?<sNum1>${NUMBER_PART})(?<sMag1>${MAG_PART})?(?:[ \t]*(?:[-\u2013\u2014]|to)[ \t]*(?<sNum2>${NUMBER_PART})(?<sMag2>${MAG_PART})?)?(?:[ \t]*(?<sSym>[€£¥₹₩₪¢\$])(?!\d)|[ \t-]+(?<sIso>${ISO_CODES})\b|[ \t-]+(?<sWord>${MONEY_WORDS})\b)`,
  ].join("|"),
  "giu",
);

const PREFIX_SYMBOL_CURRENCY: Readonly<Record<string, string>> = {
  $: "USD",
  US$: "USD",
  CA$: "CAD",
  C$: "CAD",
  AU$: "AUD",
  A$: "AUD",
  NZ$: "NZD",
  HK$: "HKD",
  MX$: "MXN",
  S$: "SGD",
  R$: "BRL",
  "€": "EUR",
  "£": "GBP",
  "¥": "JPY",
  "₹": "INR",
  "₩": "KRW",
  "₪": "ILS",
};

const SUFFIX_SYMBOL_CURRENCY: Readonly<
  Record<string, { readonly currency: string; readonly pow10: number }>
> = {
  $: { currency: "USD", pow10: 0 },
  "€": { currency: "EUR", pow10: 0 },
  "£": { currency: "GBP", pow10: 0 },
  "¥": { currency: "JPY", pow10: 0 },
  "₹": { currency: "INR", pow10: 0 },
  "₩": { currency: "KRW", pow10: 0 },
  "₪": { currency: "ILS", pow10: 0 },
  "¢": { currency: "USD", pow10: -2 },
};

const WORD_CURRENCY = (
  word: string,
): { readonly currency: string; readonly pow10: number } | null => {
  const lower = word.toLowerCase();
  if (lower.startsWith("dollar") || lower.startsWith("buck")) return { currency: "USD", pow10: 0 };
  if (lower.startsWith("cent")) return { currency: "USD", pow10: -2 };
  if (lower.startsWith("euro")) return { currency: "EUR", pow10: 0 };
  if (lower.startsWith("pound")) return { currency: "GBP", pow10: 0 };
  if (lower === "pence") return { currency: "GBP", pow10: -2 };
  if (lower === "yen") return { currency: "JPY", pow10: 0 };
  if (lower.startsWith("rupee")) return { currency: "INR", pow10: 0 };
  if (lower.startsWith("franc")) return { currency: "CHF", pow10: 0 };
  if (lower.startsWith("peso")) return { currency: "PESO", pow10: 0 };
  if (lower.startsWith("shekel")) return { currency: "ILS", pow10: 0 };
  if (lower.startsWith("kron")) return { currency: "KRON", pow10: 0 };
  if (lower === "yuan" || lower === "renminbi") return { currency: "CNY", pow10: 0 };
  return null;
};

const magnitudePow10 = (raw: string | undefined): number => {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "k" || trimmed === "thousand") return 3;
  if (trimmed === "m" || trimmed === "mn" || trimmed === "mm" || trimmed === "million") return 6;
  if (trimmed === "b" || trimmed === "bn" || trimmed === "billion") return 9;
  if (trimmed === "t" || trimmed === "trillion") return 12;
  return 0;
};

const isAcceptedIsoCode = (raw: string): string | null => {
  const upper = raw.toUpperCase();
  if (raw !== upper && !CASE_INSENSITIVE_ISO_CODES.has(upper)) return null;
  return upper === "RMB" ? "CNY" : upper;
};

const normalizeDecimal = (rawNum: string, pow10: number): string | null => {
  const cleaned = rawNum.replaceAll(",", "");
  const dot = cleaned.indexOf(".");
  const intPart = dot === -1 ? cleaned : cleaned.slice(0, dot);
  const fracPart = dot === -1 ? "" : cleaned.slice(dot + 1);
  const digits = `${intPart}${fracPart}`;
  if (!/^\d+$/u.test(digits)) return null;
  const decimalPos = intPart.length + pow10;
  let result: string;
  if (decimalPos <= 0) {
    result = `0.${"0".repeat(-decimalPos)}${digits}`;
  } else if (decimalPos >= digits.length) {
    result = `${digits}${"0".repeat(decimalPos - digits.length)}`;
  } else {
    result = `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }
  const [rawInt = "0", rawFrac = ""] = result.split(".");
  const trimmedInt = rawInt.replace(/^0+(?=\d)/u, "") || "0";
  const trimmedFrac = rawFrac.replace(/0+$/u, "");
  return trimmedFrac.length > 0 ? `${trimmedInt}.${trimmedFrac}` : trimmedInt;
};

interface ExtractedMoneyAmount {
  readonly key: string;
  readonly raw: string;
}

const extractMoneyAmounts = (text: string): ReadonlyArray<ExtractedMoneyAmount> => {
  const amounts: Array<ExtractedMoneyAmount> = [];
  const push = (
    currency: string,
    num: string | undefined,
    mag: string | undefined,
    unitPow10: number,
    raw: string,
  ) => {
    if (!num) return;
    const normalized = normalizeDecimal(num, magnitudePow10(mag) + unitPow10);
    if (normalized !== null) amounts.push({ key: `${currency}:${normalized}`, raw });
  };

  for (const match of text.matchAll(MONEY_PATTERN)) {
    const groups = match.groups;
    if (!groups) continue;
    const raw = match[0];

    if (groups.pSym !== undefined) {
      const symbolKey =
        groups.pSym.length === 2 && groups.pSym !== groups.pSym.toUpperCase()
          ? "$"
          : groups.pSym.toUpperCase();
      const trailingIso = groups.pIso ? isAcceptedIsoCode(groups.pIso) : null;
      const currency =
        symbolKey === "$" && trailingIso !== null
          ? trailingIso
          : (PREFIX_SYMBOL_CURRENCY[symbolKey] ?? "USD");
      push(currency, groups.pNum1, groups.pMag1, 0, raw);
      push(currency, groups.pNum2, groups.pMag2, 0, raw);
      continue;
    }

    if (groups.cIso !== undefined) {
      const currency = isAcceptedIsoCode(groups.cIso);
      if (currency === null) continue;
      push(currency, groups.cNum1, groups.cMag1, 0, raw);
      push(currency, groups.cNum2, groups.cMag2, 0, raw);
      continue;
    }

    if (groups.sSym !== undefined) {
      const mapped = SUFFIX_SYMBOL_CURRENCY[groups.sSym];
      if (!mapped) continue;
      push(mapped.currency, groups.sNum1, groups.sMag1, mapped.pow10, raw);
      push(mapped.currency, groups.sNum2, groups.sMag2, mapped.pow10, raw);
      continue;
    }

    if (groups.sIso !== undefined) {
      const currency = isAcceptedIsoCode(groups.sIso);
      if (currency === null) continue;
      push(currency, groups.sNum1, groups.sMag1, 0, raw);
      push(currency, groups.sNum2, groups.sMag2, 0, raw);
      continue;
    }

    if (groups.sWord !== undefined) {
      const mapped = WORD_CURRENCY(groups.sWord);
      if (!mapped) continue;
      push(mapped.currency, groups.sNum1, groups.sMag1, mapped.pow10, raw);
      push(mapped.currency, groups.sNum2, groups.sMag2, mapped.pow10, raw);
    }
  }

  return amounts;
};

export function prepareMailInput(mail: {
  readonly title: string;
  readonly body: string;
  readonly questions: ReadonlyArray<OpenMailQuestion>;
  readonly cards?: MailCards | undefined;
}): PreparedMailForWriter {
  const rawBulletCards = Object.entries(mail.cards ?? {}).flatMap(([cardId, card]) =>
    card.preview.show === "bullets"
      ? [
          {
            cardId,
            title: card.title,
            ...(card.preview.note !== undefined ? { note: card.preview.note } : {}),
            ...(card.preview.badge !== undefined ? { badge: card.preview.badge } : {}),
            bullets: card.preview.bullets,
          },
        ]
      : [],
  );

  const allRawText = [
    mail.title,
    mail.body,
    ...mail.questions.flatMap((q) => [q.header, q.question]),
    ...rawBulletCards.flatMap((c) => [c.title, c.note ?? "", c.badge ?? "", ...c.bullets]),
  ].join("\n");

  const targetToPlaceholder = new Map<string, string>();
  const placeholderToTarget = new Map<string, string>();
  let nextIndex = 1;

  const registerTarget = (target: string): string => {
    const existing = targetToPlaceholder.get(target);
    if (existing !== undefined) return existing;
    const prefix = placeholderPrefixFor(target);
    let candidate = `${prefix}${nextIndex}`;
    nextIndex += 1;
    while (allRawText.includes(candidate) || placeholderToTarget.has(candidate)) {
      candidate = `${prefix}${nextIndex}`;
      nextIndex += 1;
    }
    targetToPlaceholder.set(target, candidate);
    placeholderToTarget.set(candidate, target);
    return candidate;
  };

  const protectedTitle = replaceLinksInText(mail.title, registerTarget);
  const protectedBody = replaceLinksInText(mail.body, registerTarget);
  const protectedQuestions = mail.questions.map((question) => ({
    header: replaceLinksInText(question.header, registerTarget),
    question: replaceLinksInText(question.question, registerTarget),
  }));

  const protectedCards = rawBulletCards.map((card) => {
    const cardTargets = new Set<string>();
    const title = replaceLinksInText(card.title, registerTarget);
    for (const target of title.targets) cardTargets.add(target);
    const note =
      card.note !== undefined ? replaceLinksInText(card.note, registerTarget) : undefined;
    if (note) for (const target of note.targets) cardTargets.add(target);
    const badge =
      card.badge !== undefined ? replaceLinksInText(card.badge, registerTarget) : undefined;
    if (badge) for (const target of badge.targets) cardTargets.add(target);
    const bullets = card.bullets.map((bullet) => {
      const protectedBullet = replaceLinksInText(bullet, registerTarget);
      for (const target of protectedBullet.targets) cardTargets.add(target);
      return protectedBullet.text;
    });
    const scrubbed: MailCardPreviewInput = {
      cardId: card.cardId,
      title: scrubSecrets(title.text),
      ...(note !== undefined ? { note: scrubSecrets(note.text) } : {}),
      ...(badge !== undefined ? { badge: scrubSecrets(badge.text) } : {}),
      bullets: bullets.map((bullet) => scrubSecrets(bullet)),
    };
    const moneySource = [title.text, note?.text ?? "", badge?.text ?? "", ...bullets].join("\n");
    return { scrubbed, cardTargets, moneySource };
  });

  const selected = selectMailCardPreviews(protectedCards.map((entry) => entry.scrubbed));
  const includedEntries = protectedCards.filter((entry) =>
    selected.includedCardIds.has(entry.scrubbed.cardId),
  );

  const requiredBodyLinks = new Set(
    [...protectedBody.targets].filter((target) => isRequiredLinkTarget(target)),
  );
  const allowedLinks = new Set<string>([
    ...protectedTitle.targets,
    ...protectedBody.targets,
    ...protectedQuestions.flatMap((q) => [...q.header.targets, ...q.question.targets]),
    ...includedEntries.flatMap((entry) => [...entry.cardTargets]),
  ]);

  const allowedMoneyText = [
    protectedTitle.text,
    protectedBody.text,
    ...protectedQuestions.flatMap((q) => [q.header.text, q.question.text]),
    ...includedEntries.map((entry) => entry.moneySource),
  ].join("\n");
  const allowedMoneyKeys = new Set(extractMoneyAmounts(allowedMoneyText).map((entry) => entry.key));

  return {
    title: scrubSecrets(protectedTitle.text),
    body: scrubSecrets(protectedBody.text),
    questions: protectedQuestions.map((question) => ({
      header: scrubSecrets(question.header.text),
      question: scrubSecrets(question.question.text),
    })),
    cardPreviews: selected.included,
    allowedCardIds: selected.includedCardIds,
    guard: {
      placeholderToTarget,
      requiredBodyLinks,
      allowedLinks,
      allowedMoneyKeys,
    },
  };
}

export function validateMailWrittenOutput(input: {
  readonly rawTitle: string;
  readonly rawMessage: string;
  readonly rawPreviews: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  readonly restoredTitle: string;
  readonly restoredMessage: string;
  readonly restoredPreviews: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  readonly guard: MailLinkGuardState;
}): string | null {
  const messageTargets = extractLinkTargets(input.restoredMessage);
  for (const required of input.guard.requiredBodyLinks) {
    if (!messageTargets.has(required)) {
      return `Mail writer dropped required link "${required}".`;
    }
  }

  const allRestoredTexts = [
    input.restoredTitle,
    input.restoredMessage,
    ...Object.values(input.restoredPreviews ?? {}).flat(),
  ];
  for (const text of allRestoredTexts) {
    for (const target of extractLinkTargets(text)) {
      if (!input.guard.allowedLinks.has(target)) {
        return `Mail writer introduced unknown link target "${target}".`;
      }
    }
  }

  // Check money on pre-restoration text so link placeholders cannot trigger false matches on URLs.
  const allRawTexts = [
    input.rawTitle,
    input.rawMessage,
    ...Object.values(input.rawPreviews ?? {}).flat(),
  ];
  for (const text of allRawTexts) {
    for (const amount of extractMoneyAmounts(text)) {
      if (!input.guard.allowedMoneyKeys.has(amount.key)) {
        return `Mail writer changed or invented money amount "${amount.raw}".`;
      }
    }
  }

  return null;
}
