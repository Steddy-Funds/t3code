/**
 * How long a sandbox runs that T3 starts, how large it is, and how many threads share it. All of it
 * stands here, so that it can be changed in one place. The spending limits of the settings can only
 * make it less.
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
/** A thread leaves one that ends within `LASTS` for one that runs, and this late also for a new one. */
export const NEW_BEFORE_END = 30 * MINUTE;
/** What is left when the agent in a sandbox that gets no more time hears of its end. */
export const END_NOTICES = [30 * MINUTE, 10 * MINUTE];
/** After T3 could not move a thread by itself. */
export const MOVE_AGAIN_AFTER = 10 * MINUTE;

/** What T3 makes for a thread, so that others can join it. */
export const SHARED_SIZE = { cpuMillicores: 4000, memoryBytes: 8 * GIB, diskBytes: 10 * GIB };
/** What it makes where no other thread joins, or where the limits don't allow the larger one. */
export const OWN_SIZE = { ...SHARED_SIZE, cpuMillicores: 2000, memoryBytes: 4 * GIB };
/** The least a thread can work with, and what one that works counts for. */
export const LEAST = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: GIB };
/** What a thread that waits for its next message keeps of that. */
export const IDLE_SHARE = 1 / 4;
/** What jobs leave to Boat's agent, its snapshots of new files, the system and T3's worker. */
export const BOATS_OWN_MEMORY = 1.5 * GIB;
/** The same in Docker's, where nothing but the system and the worker runs beside the jobs. */
export const DOCKERS_OWN_MEMORY = 0.75 * GIB;
/** What stays free on the disk beside a new copy, for what the thread installs and builds. */
export const SPARE_DISK = 3 * GIB;
/** Room is what was free over about this long, so an install of two minutes doesn't fill one. */
export const AVERAGE_OVER = 5 * MINUTE;
