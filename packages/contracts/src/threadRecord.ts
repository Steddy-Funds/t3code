import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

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

/** Anything else worth keeping: a comment, an idea, a concern, a preference, a fact. */
export const ThreadRecordRemark = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
  quote: Schema.NullOr(Schema.String),
  saidAt: IsoDateTime,
});
export type ThreadRecordRemark = typeof ThreadRecordRemark.Type;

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
  remarks: Schema.Array(ThreadRecordRemark),
  /** What the agent asked the user. */
  questions: Schema.Array(ThreadRecordQuestion),
  /** How far into the thread this record reads. */
  cursor: Schema.Struct({
    /** Every turn up to this one is read, its messages and its outcome. */
    runOrdinal: NonNegativeInt,
    /** Messages already read from later turns, which have not ended. */
    readMessageIds: Schema.Array(Schema.String),
    /** How far imported history is read: its messages belong to no turn. Ids tell equal times apart. */
    importedAt: Schema.NullOr(IsoDateTime),
    importedIds: Schema.Array(Schema.String),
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
  /** Empty for no change: a model asked for null here sometimes writes its own text for it. */
  goal: Schema.NullOr(Schema.String).pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({ decode: (goal) => goal ?? "", encode: (goal) => goal }),
    ),
  ),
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
  remarks: Schema.Array(
    Schema.Struct({
      message: Schema.NullOr(Schema.String),
      summary: Schema.String,
      quote: Schema.NullOr(Schema.String),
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
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,59}(\/[a-z0-9][a-z0-9._-]{0,79}\.[a-z0-9]{1,15})?$/),
).annotate({
  description:
    "Lowercase, such as `checklist`, or `plaid-unlink/bank-link.tsp` to keep a file type.",
});

/** Also a text file of the thread's `keep` folder, which its record has a copy of. */
const ThreadRecordNoteToRead = Schema.String.check(
  Schema.isPattern(
    /^(?:keep\/.{1,300}|[a-z0-9][a-z0-9-]{0,59}(\/[a-z0-9][a-z0-9._-]{0,79}\.[a-z0-9]{1,15})?)$/,
  ),
).annotate({
  description:
    "A name from `notes`. `keep/…` is a text file from the thread's `keep` folder in its sandbox.",
});

export const ThreadRecordListInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  query: Schema.optional(Schema.String).annotate({
    description: "Each word must be in the title, the record or a note.",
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
      /** Notes with a word of `query` in their name or text, most words first. */
      matchedNotes: Schema.Array(Schema.String),
      updatedAt: IsoDateTime,
      /** Set when the user deleted the thread: its record stays, the thread is gone. */
      deletedAt: Schema.optionalKey(IsoDateTime),
    }),
  ),
  nextCursor: Schema.NullOr(NonNegativeInt),
});

export const ThreadRecordReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId),
  note: Schema.optional(ThreadRecordNoteToRead),
});

export const ThreadRecordReadResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.String,
  text: Schema.String,
  /** The file on the machine that holds the record, or the note that was read. Not in a sandbox. */
  path: Schema.optionalKey(Schema.String),
  notes: Schema.Array(Schema.String),
  updatedAt: IsoDateTime,
  deletedAt: Schema.optionalKey(IsoDateTime),
  /** Threads this one came from that have their own record: a fork's or child's earlier asks. */
  parents: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      link: Schema.String,
      deletedAt: Schema.optionalKey(IsoDateTime),
    }),
  ),
  /** True while messages the record does not cover yet wait for its writer. */
  behind: Schema.Boolean,
  cloudflare: Schema.Literals(["off", "saved", "waiting", "failing"]),
});

export const ThreadRecordHistoryInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId),
  note: Schema.optional(ThreadRecordNoteToRead).annotate({
    description: "Only this note, deleted ones too. Default: the record and all notes.",
  }),
  version: Schema.optional(Schema.String).annotate({
    description: "Read the record, or `note`, as it was in this version.",
  }),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});

export const ThreadRecordHistoryResult = Schema.Struct({
  threadId: ThreadId,
  deletedAt: Schema.optionalKey(IsoDateTime),
  /** With `version`: the text as it was. */
  text: Schema.optionalKey(Schema.String),
  /** Newest first. */
  changes: Schema.Array(
    Schema.Struct({ version: Schema.String, at: IsoDateTime, summary: Schema.String }),
  ),
  nextCursor: Schema.NullOr(NonNegativeInt),
  /** True while newer changes are still on their way into the history. */
  behind: Schema.Boolean,
});

const ThreadArtifactName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400));

const ThreadArtifactVersionId = Schema.String.check(Schema.isMaxLength(64));

export const ThreadArtifactsInput = Schema.Struct({ threadId: ThreadId });

export const ThreadArtifactsOverview = Schema.Struct({
  enabled: Schema.Boolean,
  record: Schema.NullOr(Schema.Struct({ asks: NonNegativeInt, unfinishedAsks: NonNegativeInt })),
  notes: Schema.Array(Schema.String),
  updatedAt: Schema.NullOr(IsoDateTime),
  behind: Schema.Boolean,
  cloudflare: ThreadRecordReadResult.fields.cloudflare,
});
export type ThreadArtifactsOverview = typeof ThreadArtifactsOverview.Type;

export const ThreadArtifactReadInput = Schema.Struct({
  threadId: ThreadId,
  note: Schema.optionalKey(ThreadArtifactName),
  version: Schema.optionalKey(ThreadArtifactVersionId),
});
export type ThreadArtifactReadInput = typeof ThreadArtifactReadInput.Type;

export const ThreadArtifactText = Schema.Struct({ text: Schema.String });
export type ThreadArtifactText = typeof ThreadArtifactText.Type;

export const ThreadArtifactHistoryInput = Schema.Struct({
  threadId: ThreadId,
  note: Schema.optionalKey(ThreadArtifactName),
  all: Schema.optionalKey(Schema.Boolean),
  cursor: Schema.optionalKey(ThreadArtifactVersionId),
});
export type ThreadArtifactHistoryInput = typeof ThreadArtifactHistoryInput.Type;

export const ThreadArtifactHistory = Schema.Struct({
  changes: Schema.Array(
    Schema.Struct({
      version: Schema.String,
      at: IsoDateTime,
      summary: Schema.String,
      note: Schema.NullOr(Schema.String),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
  behind: Schema.Boolean,
});
export type ThreadArtifactHistory = typeof ThreadArtifactHistory.Type;

export class ThreadArtifactReadError extends Schema.TaggedError<ThreadArtifactReadError>()(
  "ThreadArtifactReadError",
  {
    reason: Schema.Literals(["notFound", "preparing", "off", "storage"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "notFound":
        return "This artifact is no longer there.";
      case "preparing":
        return "The history is being put together. Try again in a minute.";
      case "off":
        return "The history is put together once thread records are on again.";
      case "storage":
        return "The artifact could not be read. Try again.";
    }
  }
}

/** Deletes everything kept for one thread, history included. For people only: agents have no tool. */
export const ThreadRecordRemoveInput = Schema.Struct({ threadId: ThreadId });

export class ThreadRecordRemoveError extends Schema.TaggedError<ThreadRecordRemoveError>()(
  "ThreadRecordRemoveError",
  {
    reason: Schema.Literals(["notFound", "cloudflare", "copyLeft", "storage"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "notFound":
        return "This thread has no record.";
      case "cloudflare":
        return "Cloudflare did not delete the record's repository. Nothing was removed.";
      case "copyLeft":
        return "Removed here. A Cloudflare account that is not connected still has a copy: connect it and remove the record again.";
      case "storage":
        return "The record could not be removed completely. Try again.";
    }
  }
}

export const ThreadRecordNoteInput = Schema.Struct({
  name: ThreadRecordNoteName,
  text: Schema.optional(
    Schema.String.check(Schema.isMaxLength(THREAD_RECORD_NOTE_MAX_CHARS)),
  ).annotate({ description: "Replaces the note. Empty deletes it." }),
  path: Schema.optional(Schema.String).annotate({
    description: "Instead of `text`: the file to save, absolute or from this thread's checkout.",
  }),
});

export const ThreadRecordNoteResult = Schema.Struct({
  notes: Schema.Array(Schema.String),
  /** Set when the saved text is not what was passed. */
  warning: Schema.optionalKey(Schema.String),
});
