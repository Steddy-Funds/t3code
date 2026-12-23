/**
 * How long a sandbox runs that T3 starts, how large it is, and how many threads share it. All of it
 * stands here, so that it can be changed in one place. The spending limits of the settings can only
 * make it less.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GIB = 1024 ** 3;

/**
 * Whether threads and tasks join a sandbox that runs for another one. Off until T3's worker needs
 * the same memory however many were there. Tests turn it on.
 */
export const SHARING = { on: false };

/** The first time it is paid for. */
export const FIRST_TTL_SECONDS = (4 * HOUR) / 1000;
/** Counted from its start. */
export const LONGEST = 7 * 24 * HOUR;
/** What is added at a time while it is in use, and how much is left then. */
export const STEP = HOUR;
export const LEFT_IN_USE = 2 * HOUR;
/** One that has not answered for this long gets no more time, however unfinished its jobs look. */
export const SILENT_FOR = 15 * MINUTE;
/**
 * One that has not answered for this long is given up, and its threads go on in another. A worker
 * that starts again after a dropped line or a restart of T3 answers within two minutes or so.
 */
export const GIVEN_UP_AFTER = 5 * MINUTE;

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

const DISK = 10 * GIB;
/** What T3 makes where no other thread joins. */
export const OWN_SIZE = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: DISK };
/**
 * What it makes for a thread so that others can join: the first that the provider has, that leaves
 * room for one more of `OWN_SIZE`, and that costs at most `MOST_OF_CAP` of what may still be spent.
 */
export const SHARED_SIZES = [
  { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: DISK },
  { cpuMillicores: 4000, memoryBytes: 8 * GIB, diskBytes: DISK },
  OWN_SIZE,
] as const;
export const MOST_OF_CAP = 1 / 2;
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
