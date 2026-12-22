import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, ThreadId } from "./baseSchemas.ts";
import { OrchestratorMcpEnvironmentTarget } from "./orchestratorMcp.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ThreadRecordAskStatus = Schema.Literals([
  "open",
  "in_progress",
  "built",
  "deferred",
  "dropped",
]);
export type ThreadRecordAskStatus = typeof ThreadRecordAskStatus.Type;

export const ThreadRecordAsk = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
  /** The user's exact words, or null when the writer's quote was not found in their message. */
  quote: Schema.NullOr(Schema.String),
  status: ThreadRecordAskStatus,
  /** Evidence for built, what it waits for when deferred, or what is left. */
  note: Schema.String,
  askedAt: IsoDateTime,
});
export type ThreadRecordAsk = typeof ThreadRecordAsk.Type;

export const ThreadRecordDecision = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
  quote: Schema.NullOr(Schema.String),
  decidedAt: IsoDateTime,
  replacedBy: Schema.NullOr(Schema.String),
});
export type ThreadRecordDecision = typeof ThreadRecordDecision.Type;

export const ThreadRecordQuestion = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  answer: Schema.NullOr(Schema.String),
  askedAt: IsoDateTime,
});
export type ThreadRecordQuestion = typeof ThreadRecordQuestion.Type;

export const ThreadRecord = Schema.Struct({
  goal: Schema.String,
  asks: Schema.Array(ThreadRecordAsk),
  decisions: Schema.Array(ThreadRecordDecision),
  /** What the agent asked the user. */
  questions: Schema.Array(ThreadRecordQuestion),
  /** How far into the thread this record reads. */
  cursor: Schema.Struct({
    /** Every turn up to this one is read, its messages and its outcome. */
    runOrdinal: NonNegativeInt,
    /** Messages already read from later turns, which have not ended. */
    readMessageIds: Schema.Array(Schema.String),
    /** The last imported message read. Those belong to no turn. */
    importedAt: Schema.NullOr(IsoDateTime),
    /** When the latest thing read happened. */
    readThrough: Schema.NullOr(IsoDateTime),
    /** False while the first pass over an older thread's history is still under way. */
    caughtUp: Schema.Boolean,
  }),
  writer: Schema.NullOr(Schema.Struct({ instanceId: ProviderInstanceId, model: Schema.String })),
});
export type ThreadRecord = typeof ThreadRecord.Type;

/**
 * What the writer model returns: changes, never the whole record, so nothing it leaves out is
 * lost. Every key is required because OpenAI's structured output accepts no optional ones.
 */
export const ThreadRecordChanges = Schema.Struct({
  goal: Schema.NullOr(Schema.String),
  asks: Schema.Array(
    Schema.Struct({
      id: Schema.NullOr(Schema.String),
      message: Schema.NullOr(Schema.String),
      summary: Schema.String,
      quote: Schema.NullOr(Schema.String),
      status: ThreadRecordAskStatus,
      statusQuote: Schema.NullOr(Schema.String),
      note: Schema.String,
    }),
  ),
  decisions: Schema.Array(
    Schema.Struct({
      message: Schema.NullOr(Schema.String),
      summary: Schema.String,
      quote: Schema.NullOr(Schema.String),
      replaces: Schema.NullOr(Schema.String),
    }),
  ),
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.NullOr(Schema.String),
      message: Schema.NullOr(Schema.String),
      text: Schema.String,
      answer: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ThreadRecordChanges = typeof ThreadRecordChanges.Type;

const THREAD_RECORD_NOTE_MAX_CHARS = 60_000;

export const ThreadRecordNoteName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,59}$/),
).annotate({ description: "Lowercase letters, digits and dashes." });

export const ThreadRecordListInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  query: Schema.optional(Schema.String).annotate({
    description: "Words in the title or the record.",
  }),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});

export const ThreadRecordListResult = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      link: Schema.String,
      goal: Schema.String,
      unfinishedAsks: NonNegativeInt,
      updatedAt: IsoDateTime,
    }),
  ),
  nextCursor: Schema.NullOr(NonNegativeInt),
});

export const ThreadRecordReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId),
  note: Schema.optional(ThreadRecordNoteName),
});

export const ThreadRecordReadResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.String,
  text: Schema.String,
  /** The Markdown file on the machine that holds the record. */
  path: Schema.String,
  notes: Schema.Array(Schema.String),
  updatedAt: IsoDateTime,
  /** Threads this one came from that have their own record: a fork's or child's earlier asks. */
  parents: Schema.Array(
    Schema.Struct({ threadId: ThreadId, title: Schema.String, link: Schema.String }),
  ),
  /** True while messages the record does not cover yet wait for its writer. */
  behind: Schema.Boolean,
  cloudflare: Schema.Literals(["off", "saved", "waiting", "failing"]),
});

export const ThreadRecordNoteInput = Schema.Struct({
  name: ThreadRecordNoteName,
  text: Schema.String.check(Schema.isMaxLength(THREAD_RECORD_NOTE_MAX_CHARS)).annotate({
    description: "Markdown, replacing the note. Empty deletes it.",
  }),
});
