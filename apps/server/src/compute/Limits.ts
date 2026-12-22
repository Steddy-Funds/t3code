/**
 * How long a sandbox runs that T3 starts, and how many threads share it. All of it stands here, so
 * that it can be changed in one place. The spending limits of the settings can only make it less.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GIB = 1024 ** 3;

/** The first time it is paid for. */
export const FIRST_TTL_SECONDS = (4 * HOUR) / 1000;
/** Counted from its start. */
export const LONGEST = 7 * 24 * HOUR;
/** What is added at a time while it is in use, and how much is left then. */
export const STEP = HOUR;
export const LEFT_IN_USE = 2 * HOUR;
/** One that has not answered for this long gets no more time, however unfinished its jobs look. */
export const SILENT_FOR = 15 * MINUTE;

/** Without use by any of its threads. */
export const idleAfter = HOUR;
/** The same for a task that has it alone and is done, for its folder in one it shares, and before a
 * sandbox has to give way to a thread that needs the room. */
export const doneIdleAfter = 5 * MINUTE;
/** Once all are settled. One can be taken up again, and a new one can join. */
export const settledAfter = 20 * MINUTE;
/** While its provider is emptied. Enough for the next message in a queue. */
export const drainIdleAfter = MINUTE;
export const retryAfter = 5 * MINUTE;

/** One that ends sooner takes no new thread, which would soon have to go on in another. */
export const LASTS = HOUR;
