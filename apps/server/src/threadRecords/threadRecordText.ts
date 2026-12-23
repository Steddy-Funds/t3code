import {
  type ThreadRecord,
  type ThreadRecordAsk,
  type ThreadRecordAskStatus,
  type ThreadRecordChanges,
  ThreadRecordNoteName,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { scrubSecrets } from "../feedback/scrubFeedback.ts";
import { ownWords } from "./userWords.ts";

/** One thing that happened in the thread, as the writer model sees it. */
export interface RecordEntry {
  readonly kind:
    | "user"
    | "user answered"
    | "answered"
    | "page comments"
    | "guest"
    | "brief"
    | "agent"
    | "other agent";
  readonly at: string;
  readonly text: string;
}

export const EMPTY_RECORD: ThreadRecord = {
  goal: "",
  asks: [],
  decisions: [],
  remarks: [],
  questions: [],
  cursor: {
    runOrdinal: 0,
    readMessageIds: [],
    importedAt: null,
    importedIds: [],
    readThrough: null,
    caughtUp: false,
  },
  writer: null,
};

const MAX_QUOTE_CHARS = 500;
const isNoteName = Schema.is(ThreadRecordNoteName);
const isUser = (kind: RecordEntry["kind"]) => kind === "user" || kind === "user answered";
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const comparable = (text: string) =>
  oneLine(text).replace(/[“”]/gu, '"').replace(/[‘’]/gu, "'").toLowerCase();

const clean = (text: string) => oneLine(scrubSecrets(text));

/** The writer's own words. Message labels mean nothing outside the request that carried them. */
const written = (text: string) =>
  clean(text.replace(/\s*\((?:in |see )?m\d+(?:, ?m\d+)*\)|\bm\d+: */gu, ""));

/** What the user said in an entry, without the agent's question or anything else not theirs. */
const spoken = ({ kind, text }: RecordEntry) =>
  ownWords(kind.endsWith("answered") ? text.replace(/^Q: .*$/gmu, "") : text);

/** `quote` when one of `entries` holds it word for word, else null: a model may invent one. */
const checkedQuote = (quote: string | null, entries: ReadonlyArray<RecordEntry>) => {
  if (quote === null) return null;
  const wanted = oneLine(quote).replace(/^["“]|["”]$/gu, "");
  if (wanted.length === 0 || wanted.length > MAX_QUOTE_CHARS) return null;
  const needle = comparable(wanted);
  return entries.some((entry) => comparable(spoken(entry)).includes(needle)) ? clean(wanted) : null;
};

const nextId = (prefix: string, rows: ReadonlyArray<{ readonly id: string }>) =>
  `${prefix}${rows.reduce((highest, { id }) => Math.max(highest, Number(id.slice(1)) || 0), 0) + 1}`;

const messageLabel = (index: number) => `m${index + 1}`;

/**
 * Merges what the writer returned. Asks and decisions are only ever added or updated here, so
 * nothing the user said can leave the record because a model forgot to repeat it.
 */
export function applyRecordChanges(
  record: ThreadRecord,
  changes: ThreadRecordChanges,
  entries: ReadonlyArray<RecordEntry>,
): ThreadRecord {
  const lastAt = entries.at(-1)?.at ?? "";
  const at = (label: string | null) =>
    entries.find((_, index) => messageLabel(index) === label)?.at ?? lastAt;
  const quotable = entries.filter(
    ({ kind }) => isUser(kind) || ["answered", "brief", "page comments"].includes(kind),
  );
  const fromUser = entries.filter(({ kind }) => isUser(kind));

  const settledStatus = (
    change: ThreadRecordChanges["asks"][number],
    before: ThreadRecordAskStatus,
  ): ThreadRecordAskStatus => {
    if (change.status === "dropped" && before !== "dropped") {
      return checkedQuote(change.statusQuote, fromUser) === null ? before : "dropped";
    }
    if (change.status === "built" && change.note.trim() === "") {
      return before === "built" ? "built" : "in_progress";
    }
    return change.status;
  };

  const asks = [...record.asks];
  for (const change of changes.asks) {
    const index = asks.findIndex(({ id }) => id === change.id);
    const current = asks[index];
    const summary = written(change.summary);
    if (current === undefined) {
      if (summary === "") continue;
      asks.push({
        id: nextId("A", asks),
        summary,
        quote: checkedQuote(change.quote, quotable),
        status: settledStatus(change, "open"),
        note: written(change.note),
        askedAt: at(change.message),
      });
      continue;
    }
    asks[index] = {
      ...current,
      summary: summary || current.summary,
      quote: current.quote ?? checkedQuote(change.quote, quotable),
      status: settledStatus(change, current.status),
      note: written(change.note) || current.note,
    };
  }

  const decisions = [...record.decisions];
  for (const change of changes.decisions) {
    const summary = written(change.summary);
    if (summary === "") continue;
    const id = nextId("D", decisions);
    const replaced = decisions.findIndex((decision) => decision.id === change.replaces);
    const earlier = decisions[replaced];
    if (earlier !== undefined) decisions[replaced] = { ...earlier, replacedBy: id };
    decisions.push({
      id,
      summary,
      quote: checkedQuote(change.quote, quotable),
      decidedAt: at(change.message),
      replacedBy: null,
    });
  }

  const remarks = [...record.remarks];
  for (const change of changes.remarks) {
    const summary = written(change.summary);
    if (summary === "" || remarks.some((remark) => remark.summary === summary)) continue;
    remarks.push({
      id: nextId("C", remarks),
      summary,
      quote: checkedQuote(change.quote, quotable),
      saidAt: at(change.message),
    });
  }

  const questions = [...record.questions];
  for (const change of changes.questions) {
    const index = questions.findIndex(({ id }) => id === change.id);
    const current = questions[index];
    const text = written(change.text);
    const answer = change.answer === null ? null : written(change.answer) || null;
    if (current !== undefined) {
      questions[index] = {
        ...current,
        text: text || current.text,
        answer: answer ?? current.answer,
      };
    } else if (text !== "") {
      questions.push({ id: nextId("Q", questions), text, answer, askedAt: at(change.message) });
    }
  }

  return {
    ...record,
    goal: changes.goal === null ? record.goal : written(changes.goal) || record.goal,
    asks,
    decisions,
    remarks,
    questions,
  };
}

export const isUnfinished = (ask: ThreadRecordAsk) =>
  ask.status === "open" || ask.status === "in_progress";

const ASK_SECTIONS: ReadonlyArray<readonly [ThreadRecordAskStatus, string]> = [
  ["open", "Not started"],
  ["in_progress", "In progress"],
  ["deferred", "Put off"],
  ["built", "Built"],
  ["dropped", "Dropped by the user"],
];

const day = (at: string) => at.slice(0, 10);
const quoted = (quote: string | null) => (quote === null ? "" : ` “${quote}”`);

export const NOTES_DIR = "notes";

/** Where a note lies in the record's folder. One with a folder in its name keeps its file type. */
export const noteFile = (name: string) =>
  `${NOTES_DIR}/${name.includes("/") ? name : `${name}.md`}`;

/** The note a file in the record's folder holds, or null when no note is stored there. */
export const noteNameOf = (file: string) => {
  if (!file.startsWith(`${NOTES_DIR}/`)) return null;
  const inNotes = file.slice(NOTES_DIR.length + 1);
  const name = inNotes.includes("/") ? inNotes : inNotes.replace(/\.md$/u, "");
  return isNoteName(name) && noteFile(name) === file ? name : null;
};

export function renderRecord(
  title: string,
  record: ThreadRecord,
  notes: ReadonlyArray<string> = [],
): string {
  const section = (heading: string, lines: ReadonlyArray<string>) =>
    lines.length === 0 ? [] : [heading, "", ...lines, ""];
  const current = record.decisions.filter(({ replacedBy }) => replacedBy === null);
  const replaced = record.decisions.filter(({ replacedBy }) => replacedBy !== null);
  const waiting = record.questions.filter(({ answer }) => answer === null);
  const answered = record.questions.filter(({ answer }) => answer !== null);
  const asks = ASK_SECTIONS.flatMap(([status, heading]) =>
    section(
      `### ${heading}`,
      record.asks
        .filter((ask) => ask.status === status)
        .map(
          (ask) =>
            `- **${ask.id}** ${ask.summary}${quoted(ask.quote)} (${day(ask.askedAt)})${ask.note === "" ? "" : `. ${ask.note}`}`,
        ),
    ),
  );
  return [
    `# ${oneLine(scrubSecrets(title))}`,
    "",
    ...section("## Goal", record.goal === "" ? [] : [record.goal]),
    ...(asks.length === 0 ? [] : ["## What the user asked for", "", ...asks]),
    ...section(
      "## Decisions",
      current.map(
        (decision) =>
          `- **${decision.id}** ${decision.summary}${quoted(decision.quote)} (${day(decision.decidedAt)})`,
      ),
    ),
    ...section(
      "## Comments, ideas and concerns",
      record.remarks.map(
        ({ id, summary, quote, saidAt }) =>
          `- **${id}** ${summary}${quoted(quote)} (${day(saidAt)})`,
      ),
    ),
    ...section(
      "## Waiting for the user's answer",
      waiting.map(({ id, text, askedAt }) => `- **${id}** ${text} (${day(askedAt)})`),
    ),
    ...section(
      "## Answered",
      answered.map(({ id, text, answer }) => `- **${id}** ${text} **${answer}**`),
    ),
    ...section(
      "## Replaced decisions",
      replaced.map(({ id, summary, replacedBy }) => `- **${id}** ${summary} (now ${replacedBy})`),
    ),
    ...section(
      "## Notes",
      notes.map((name) => `- [${name}](${noteFile(name)})`),
    ),
  ]
    .join("\n")
    .trimEnd()
    .concat("\n");
}

export const formatEntries = (entries: ReadonlyArray<RecordEntry>) =>
  entries
    .map(
      ({ kind, at, text }, index) =>
        `[${messageLabel(index)}] ${kind}, ${at.slice(0, 16)}\n${text}`,
    )
    .join("\n\n");

/** What a version changed, such as "A3 built, D4 added". Empty when nothing a reader sees did. */
export function describeChange(before: ThreadRecord, after: ThreadRecord): string {
  const changes: Array<string> = after.goal === before.goal ? [] : ["goal changed"];
  const compare = <Row extends { readonly id: string }>(
    from: ReadonlyArray<Row>,
    to: ReadonlyArray<Row>,
    describe: (row: Row, earlier: Row) => string,
  ) => {
    for (const row of to) {
      const earlier = from.find(({ id }) => id === row.id);
      if (earlier === undefined) changes.push(`${row.id} added`);
      else if (JSON.stringify(row) !== JSON.stringify(earlier))
        changes.push(describe(row, earlier));
    }
  };
  compare(before.asks, after.asks, (ask, earlier) =>
    ask.status === earlier.status
      ? `${ask.id} updated`
      : `${ask.id} ${ask.status.replace("_", " ")}`,
  );
  compare(before.decisions, after.decisions, ({ id, replacedBy }) =>
    replacedBy === null ? `${id} updated` : `${id} replaced by ${replacedBy}`,
  );
  compare(before.remarks, after.remarks, ({ id }) => `${id} updated`);
  compare(before.questions, after.questions, ({ id, answer }, earlier) =>
    answer !== null && earlier.answer === null ? `${id} answered` : `${id} updated`,
  );
  return changes.join(", ");
}
