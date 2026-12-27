import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Tags match by exact spelling and case after trimming. */
export const ThreadTag = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A thread tag must be a single line of text." : true,
  ),
);
export type ThreadTag = typeof ThreadTag.Type;

/** Tags read back from storage or a peer. Lenient so a later tag rule never fails a whole thread. */
export const StoredThreadTags = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

/** Threads with this tag run autonomous agents; clients that opt in list them in a Backgrounded shelf. */
export const BACKGROUNDED_THREAD_TAG = "backgrounded";

export function isBackgroundedThread(thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
}): boolean {
  return thread.tags?.includes(BACKGROUNDED_THREAD_TAG) === true;
}

/** Threads with this tag coordinate other agents; load management never pauses them. */
export const ORCHESTRATOR_THREAD_TAG = "orchestrator";
export const LOW_PRIORITY_THREAD_TAG = "priority:low";
export const NORMAL_PRIORITY_THREAD_TAG = "priority:normal";
export const HIGH_PRIORITY_THREAD_TAG = "priority:high";

export const ThreadPriority = Schema.Literals(["low", "normal", "high"]);
export type ThreadPriority = typeof ThreadPriority.Type;
export const THREAD_PRIORITY_TAGS = {
  high: HIGH_PRIORITY_THREAD_TAG,
  normal: NORMAL_PRIORITY_THREAD_TAG,
  low: LOW_PRIORITY_THREAD_TAG,
} as const satisfies Record<ThreadPriority, string>;
export type ThreadPriorityChoice = ThreadPriority | "default";

export function threadPriorityChanges(choice: ThreadPriorityChoice) {
  const change = (priority: ThreadPriority) => ({
    tag: THREAD_PRIORITY_TAGS[priority],
    suffix: priority,
    tagged: priority === choice,
  });
  if (choice === "low") return [change("low"), change("normal"), change("high")] as const;
  if (choice === "normal") return [change("normal"), change("low"), change("high")] as const;
  return [change("high"), change("normal"), change("low")] as const;
}

type TaggedThread = { readonly tags?: ReadonlyArray<string> | undefined };

export function threadPriorityChoice(thread: TaggedThread): ThreadPriorityChoice {
  if (thread.tags?.includes(HIGH_PRIORITY_THREAD_TAG)) return "high";
  if (thread.tags?.includes(NORMAL_PRIORITY_THREAD_TAG)) return "normal";
  if (thread.tags?.includes(LOW_PRIORITY_THREAD_TAG)) return "low";
  return "default";
}

export function explicitThreadPriority(thread: TaggedThread): ThreadPriority {
  const choice = threadPriorityChoice(thread);
  return choice === "default" ? "normal" : choice;
}

/** Load management may pause only low-priority threads. */
export function effectiveThreadPriority(thread: TaggedThread): ThreadPriority {
  const choice = threadPriorityChoice(thread);
  if (choice !== "default") return choice;
  return isBackgroundedThread(thread) ? "low" : "normal";
}

/** Experimental per-thread autonomy override; child threads inherit it with the rest of the tags. */
export const AUTONOMY_ON_THREAD_TAG = "autonomy:on";
export const AUTONOMY_OFF_THREAD_TAG = "autonomy:off";

export type ThreadAutonomy = "on" | "off" | "default";

export function threadAutonomy(thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
}): ThreadAutonomy {
  if (thread.tags?.includes(AUTONOMY_OFF_THREAD_TAG)) return "off";
  if (thread.tags?.includes(AUTONOMY_ON_THREAD_TAG)) return "on";
  return "default";
}

/** Bucket writes from a thread with this tag are `auto`: they never change a bucket someone else edited. */
export const MACHINE_BUCKETS_THREAD_TAG = "machine-buckets";
