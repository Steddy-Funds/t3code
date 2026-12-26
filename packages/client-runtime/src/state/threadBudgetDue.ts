// oxlint-disable effecttsgo/global-date -- A typed due date is read against the viewer's own calendar and clock.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HOUR_OF_A_DAY_WITHOUT_TIME = 9;
const YEARS_TO_A_LEAP_DAY = [0, 1, 2, 3, 4, 5, 6, 7, 8];

export type TypedDue =
  | { readonly type: "empty" }
  | { readonly type: "unreadable" }
  | { readonly type: "past" }
  | { readonly type: "at"; readonly at: Date };

type Word =
  | { readonly type: "unit"; readonly ms: number }
  | { readonly type: "day"; readonly fromToday: number }
  | { readonly type: "weekday"; readonly index: number }
  | { readonly type: "month"; readonly index: number }
  | { readonly type: "time"; readonly hour: number; readonly minute: number }
  | { readonly type: "half"; readonly afternoon: boolean }
  | { readonly type: "skip" };

const pad = (value: number) => String(value).padStart(2, "0");
const plain = (text: string) =>
  text.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ").replace(/\.$/, "").trim();

const unit = (ms: number): Word => ({ type: "unit", ms });
const skip: Word = { type: "skip" };

const ENGLISH_WORDS: ReadonlyArray<readonly [string, Word]> = [
  ...["m", "min", "mins"].map((text) => [text, unit(MINUTE)] as const),
  ...["h", "hr", "hrs"].map((text) => [text, unit(HOUR)] as const),
  ["d", unit(DAY)],
  ["noon", { type: "time", hour: 12, minute: 0 }],
  ["midnight", { type: "time", hour: 0, minute: 0 }],
  ...["am", "a.m"].map((text) => [text, { type: "half", afternoon: false }] as const),
  ...["pm", "p.m"].map((text) => [text, { type: "half", afternoon: true }] as const),
  ...["in", "at", "by", "on", "and"].map((text) => [text, skip] as const),
];

const LINKING_WORDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  de: ["um", "bis", "und", "uhr"],
  es: ["a las", "a la", "el", "en", "y"],
  fr: ["à", "le", "dans", "et"],
  ja: ["に", "まで", "の"],
  ko: ["에", "까지"],
  pl: ["o", "w", "we", "za", "do", "i"],
  "pt-BR": ["às", "à", "em", "de", "e"],
  ru: ["в", "во", "к", "через", "и"],
  sv: ["kl", "klockan", "om", "på", "den", "och"],
  zh: ["在", "的"],
};

const LANGUAGES = ["en", ...Object.keys(LINKING_WORDS)];

function halfDayWords(): ReadonlyArray<readonly [string, Word]> {
  return [undefined, ...LANGUAGES].flatMap((language) => {
    const format = new Intl.DateTimeFormat(language, {
      hour: "numeric",
      hour12: true,
      timeZone: "UTC",
    });
    return [false, true].flatMap((afternoon) =>
      format
        .formatToParts(Date.UTC(2023, 0, 1, afternoon ? 13 : 1))
        .filter((part) => part.type === "dayPeriod")
        .map((part) => [plain(part.value), { type: "half", afternoon }] as const),
    );
  });
}

function localeWords(locale: string): ReadonlyArray<readonly [string, Word]> {
  const words: Array<readonly [string, Word]> = [];
  const add = (text: string | undefined, word: Word) => {
    if (text !== undefined && /\p{L}/u.test(text)) words.push([plain(text), word]);
  };
  const days = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const fromToday of [0, 1, 2]) {
    const text = days.format(fromToday, "day");
    if (!/\d/.test(text)) add(text, { type: "day", fromToday });
  }
  for (const [name, ms] of [
    ["minute", MINUTE],
    ["hour", HOUR],
    ["day", DAY],
  ] as const) {
    for (const unitDisplay of ["long", "short", "narrow"] as const) {
      const format = new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay });
      for (const count of [1, 2, 5]) {
        add(format.formatToParts(count).find((part) => part.type === "unit")?.value, unit(ms));
      }
    }
  }
  for (const style of ["long", "short"] as const) {
    const weekday = new Intl.DateTimeFormat(locale, { weekday: style, timeZone: "UTC" });
    for (let index = 0; index < 7; index += 1) {
      add(weekday.format(Date.UTC(2023, 0, 1 + index)), { type: "weekday", index });
    }
    for (const options of [
      { month: style },
      { month: style, day: "numeric" },
    ] satisfies ReadonlyArray<Intl.DateTimeFormatOptions>) {
      const month = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
      for (let index = 0; index < 12; index += 1) {
        const parts = month.formatToParts(Date.UTC(2023, index, 1));
        add(parts.find((part) => part.type === "month")?.value, { type: "month", index });
      }
    }
  }
  return words;
}

function wordsIfKnown(locale: string): ReadonlyArray<readonly [string, Word]> {
  try {
    return localeWords(locale);
  } catch {
    return [];
  }
}

const vocabularies = new Map<string, ReadonlyArray<readonly [string, Word]>>();

function vocabularyOf(locale: string) {
  const known = vocabularies.get(locale);
  if (known !== undefined) return known;
  const vocabulary = [
    ...new Map([
      ...halfDayWords(),
      ...wordsIfKnown("en"),
      ...ENGLISH_WORDS,
      ...(LINKING_WORDS[locale] ?? []).map((text) => [text, skip] as const),
      ...(locale === "en" ? [] : wordsIfKnown(locale)),
    ]),
  ].sort(([left], [right]) => right.length - left.length);
  vocabularies.set(locale, vocabulary);
  return vocabulary;
}

type Token = Word | { readonly type: "number"; readonly value: number } | DateToken;
interface DateToken {
  readonly type: "date";
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function tokensOf(text: string, locale: string): ReadonlyArray<Token> | null {
  const vocabulary = vocabularyOf(locale);
  const tokens: Array<Token> = [];
  let rest = plain(text);
  while (rest !== "") {
    const date = /^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)t?/.exec(rest);
    const cjkDate = /^(?:(\d{4})\s?[年년]\s?)?(\d{1,2})\s?[月월]\s?(\d{1,2})\s?[日일号號]?/.exec(
      rest,
    );
    const clock = /^(\d{1,2}):(\d{2})(?!\d)/.exec(rest);
    const number = /^\d+(?:[.,]\d+)?/.exec(rest);
    let read = "";
    if (date) {
      read = date[0];
      tokens.push({
        type: "date",
        year: Number(date[1]),
        month: Number(date[2]) - 1,
        day: Number(date[3]),
      });
    } else if (cjkDate) {
      read = cjkDate[0];
      const month = Number(cjkDate[2]) - 1;
      const day = Number(cjkDate[3]);
      tokens.push(
        ...(cjkDate[1] === undefined
          ? [{ type: "month", index: month } as const, { type: "number", value: day } as const]
          : [{ type: "date", year: Number(cjkDate[1]), month, day } as const]),
      );
    } else if (clock) {
      read = clock[0];
      tokens.push({ type: "time", hour: Number(clock[1]), minute: Number(clock[2]) });
    } else if (number) {
      read = number[0];
      tokens.push({ type: "number", value: Number(read.replace(",", ".")) });
    } else {
      const found = vocabulary.find(
        ([word]) =>
          rest.startsWith(word) &&
          (!/[\p{Script=Latin}\p{Script=Cyrillic}]$/u.test(word) ||
            !/^\p{L}/u.test(rest.slice(word.length))),
      );
      if (found === undefined) return null;
      read = found[0];
      tokens.push(found[1]);
    }
    rest = rest.slice(read.length).replace(/^[\s.,]+/, "");
  }
  return tokens;
}

const yearAt = (token: Token | undefined) =>
  token?.type === "number" && /^\d{4}$/.test(String(token.value)) ? token.value : null;

function localMoment(year: number, month: number, day: number, hour: number, minute: number) {
  const at = new Date(year, month, day, hour, minute);
  return at.getMonth() === month &&
    at.getDate() === day &&
    at.getHours() === hour &&
    at.getMinutes() === minute
    ? at
    : null;
}

export function readTypedDue(text: string, now: Date, locale = "en"): TypedDue {
  if (text.trim() === "") return { type: "empty" };
  const unreadable: TypedDue = { type: "unreadable" };
  const tokens = tokensOf(text, locale)?.filter((token) => token.type !== "skip");
  if (tokens === undefined || tokens.length === 0) return unreadable;

  let elapsed: number | null = null;
  let day: { year: number | null; month: number; day: number } | null = null;
  let weekday: number | null = null;
  let time: { hour: number; minute: number } | null = null;
  const readHalfDay = (clock: Token, afternoon: boolean) => {
    if (time !== null || (clock.type !== "number" && clock.type !== "time")) return false;
    const { hour, minute } = clock.type === "time" ? clock : { hour: clock.value, minute: 0 };
    if (!Number.isInteger(hour) || hour > 12 || minute > 59) return false;
    time = { hour: (hour % 12) + (afternoon ? 12 : 0), minute };
    return true;
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    if (token.type === "number" && next?.type === "unit") {
      elapsed = (elapsed ?? 0) + token.value * next.ms;
      index += 1;
    } else if ((token.type === "number" || token.type === "time") && next?.type === "half") {
      if (!readHalfDay(token, next.afternoon)) return unreadable;
      index += 1;
    } else if (token.type === "half" && next !== undefined) {
      if (!readHalfDay(next, token.afternoon)) return unreadable;
      index += 1;
    } else if (token.type === "time") {
      if (time !== null || token.hour > 23 || token.minute > 59) return unreadable;
      time = token;
    } else if (token.type === "date") {
      if (day !== null || weekday !== null) return unreadable;
      day = token;
    } else if (token.type === "day") {
      if (day !== null || weekday !== null) return unreadable;
      const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + token.fromToday);
      day = { year: at.getFullYear(), month: at.getMonth(), day: at.getDate() };
    } else if (token.type === "weekday") {
      if (day !== null || weekday !== null) return unreadable;
      weekday = token.index;
    } else if (token.type === "month" && next?.type === "number") {
      if (day !== null || weekday !== null) return unreadable;
      day = { year: yearAt(tokens[index + 2]), month: token.index, day: next.value };
      index += day.year === null ? 1 : 2;
    } else if (token.type === "number" && next?.type === "month") {
      if (day !== null || weekday !== null) return unreadable;
      day = { year: yearAt(tokens[index + 2]), month: next.index, day: token.value };
      index += day.year === null ? 1 : 2;
    } else {
      return unreadable;
    }
  }

  if (elapsed !== null) {
    if (day !== null || weekday !== null || time !== null) return unreadable;
    const at = new Date(now.getTime() + elapsed);
    if (Number.isNaN(at.getTime())) return unreadable;
    return elapsed > 0 ? { type: "at", at } : { type: "past" };
  }

  const { hour, minute } = time ?? { hour: HOUR_OF_A_DAY_WITHOUT_TIME, minute: 0 };
  const on = (year: number, month: number, date: number) =>
    localMoment(year, month, date, hour, minute);
  const today = (plusDays: number) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + plusDays);
    return on(date.getFullYear(), date.getMonth(), date.getDate());
  };
  const next = (candidates: ReadonlyArray<Date | null>) =>
    candidates.find((candidate) => candidate !== null && candidate > now) ?? null;
  let at: Date | null;
  if (weekday !== null) {
    const plusDays = (weekday - now.getDay() + 7) % 7;
    at = next([today(plusDays), today(plusDays + 7)]);
  } else if (day === null) {
    at = next([today(0), today(1), today(2)]);
  } else if (day.year === null) {
    const { month, day: date } = day;
    at = next(YEARS_TO_A_LEAP_DAY.map((years) => on(now.getFullYear() + years, month, date)));
  } else {
    at = on(day.year, day.month, day.day);
  }
  if (at === null) return unreadable;
  return at > now ? { type: "at", at } : { type: "past" };
}

export function dueAsTyped(
  at: Date,
  now: Date,
  { shownTime, locale }: { readonly shownTime: string; readonly locale: string },
): string {
  const shownDay = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(at);
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const isReadBack = (text: string) => {
    const read = readTypedDue(text, now, locale);
    return (
      read.type === "at" &&
      Math.floor(read.at.getTime() / MINUTE) === Math.floor(at.getTime() / MINUTE)
    );
  };
  return (
    [shownTime, `${shownDay} ${shownTime}`, `${day} ${shownTime}`, time].find(isReadBack) ??
    `${day} ${time}`
  );
}
