import {
  CommandId,
  ComputeJobId,
  SAVED_VALUE_MAX_CHARS,
  TurnItemId,
  type ComputeElsewhereCommand,
  type ComputeFailure,
  type ComputeJob,
  type ComputeRunElsewhereInput,
  type OrchestrationV2CommandElsewhere,
  type ThreadId,
} from "@t3tools/contracts";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "@t3tools/shared/terminalOutput";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { CommandOutputHub } from "../orchestration-v2/CommandOutputHub.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import { ComputeService } from "./ComputeService.ts";
import { failure } from "./Core.ts";
import { mayRun } from "./Elsewhere.ts";
import { complete } from "./Jobs.ts";

interface Row {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly command: string;
  readonly elsewhere: OrchestrationV2CommandElsewhere;
  /** What was kept of it when T3 stopped. Its worker sends all of it again, unless that is gone. */
  readonly output?: string;
}

interface Live {
  jobId: ComputeJobId | null;
  stopped: boolean;
}

/** Runs a person's command elsewhere to its end, whoever watches, and keeps its row in the thread. */
export class ElsewhereCommands extends Context.Service<
  ElsewhereCommands,
  {
    /** Answers once the row is there. A repeated call answers with the same row. */
    readonly run: (
      actor: ComputeActor,
      input: ComputeRunElsewhereInput,
    ) => Effect.Effect<ComputeElsewhereCommand, ComputeFailure>;
    /** The row says when it really ended. */
    readonly stop: (
      actor: ComputeActor,
      input: ComputeElsewhereCommand,
    ) => Effect.Effect<void, ComputeFailure>;
  }
>()("t3/compute/ElsewhereCommands") {}

/** More than a row shows, so that it says where the beginning was cut. */
const KEPT_OUTPUT_CHARS = TERMINAL_OUTPUT_TAIL_CHARS * 4;
/** What is left of a saved value that was cut at the beginning can't be found, so it is cut off later. */
const READ_OUTPUT_CHARS = KEPT_OUTPUT_CHARS + SAVED_VALUE_MAX_CHARS;

const unreadable = () => failure("unavailable", "storage");
/** The person's rights started it. Their window and the thread's mode may change before it ends. */
const itself = (threadId: ThreadId) => ({ kind: "t3", threadId }) as const;

const make = Effect.gen(function* () {
  const compute = yield* ComputeService;
  const threads = yield* ThreadManagementService;
  const projections = yield* ProjectionStoreV2;
  const outputs = yield* CommandOutputHub;
  const scope = yield* Effect.scope;
  const running = new Map<TurnItemId, Live>();
  const upSinceMs = yield* Clock.currentTimeMillis;

  const record = (
    row: Row,
    step: "started" | "placed" | "sent" | "ended" | `kept:${number}`,
    end: {
      readonly status: "running" | "completed" | "failed" | "cancelled";
      readonly output?: string;
      readonly exitCode?: number;
    } = { status: "running" },
  ) =>
    threads
      .dispatch({
        type: "elsewhere_command.record",
        commandId: CommandId.make(`command:${row.turnItemId}:${step}`),
        ...row,
        ...end,
      })
      .pipe(Effect.mapError(unreadable), Effect.asVoid);

  const fail = (row: Row, error: ComputeFailure, output = "") =>
    record({ ...row, elsewhere: { ...row.elsewhere, failure: error } }, "ended", {
      status: "failed",
      ...(output && { output }),
    });

  const settle = Effect.fnUntraced(function* (row: Row, job: ComputeJob, output: string) {
    const { state, exit } = job;
    if (state === "not_started") return yield* fail(row, failure("unavailable", "job"), output);
    if (exit?.kind === "terminated" && state !== "cancelled") {
      const why = yield* compute.elsewhereCutOff(job);
      // T3 was down in between, which may have ended it before its time did. So the row says neither.
      if (why.code !== "denied" || job.startedAtMs >= upSinceMs)
        return yield* fail(row, why, output);
    }
    yield* record(row, "ended", {
      status: state === "cancelled" ? "cancelled" : state === "succeeded" ? "completed" : "failed",
      ...(output && { output }),
      ...(exit && exit.exitCode !== null && { exitCode: exit.exitCode }),
    });
  });

  /** `unsure` is why nobody knows whether the job began. It counts when there is none. */
  const follow = Effect.fn("ElsewhereCommands.follow")(function* (
    row: Row,
    jobId: ComputeJobId,
    unsure?: ComputeFailure,
  ) {
    const { threadId, turnItemId: itemId } = row;
    const actor = itself(threadId);
    const job = { threadId, jobId };
    let after = 0;
    let output = "";
    const read = Stream.suspend(() => compute.jobEvents(actor, { ...job, after })).pipe(
      Stream.runForEach((event) => {
        after = event.sequence;
        if (event.kind === "exit") return Effect.void;
        output = (output + event.data).slice(-READ_OUTPUT_CHARS);
        return outputs.append({ threadId, itemId, chunk: event.data });
      }),
      Effect.retry({
        while: ({ code, reason }) => code === "unavailable" && reason === "channel",
        schedule: Schedule.spaced("1 second"),
        times: 10,
      }),
      Effect.ignore,
    );
    const ended = Effect.gen(function* () {
      yield* read;
      const current = yield* compute.job(actor, job);
      return complete(current) ? current : yield* failure("busy", "job");
    }).pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- out of reach is not over: the job's end, its sandbox's or the right to it ends this wait
      Effect.retry({
        while: ({ code }) => code !== "denied" && code !== "not_found",
        schedule: Schedule.spaced("5 seconds"),
      }),
      // The right to its place ended. The command may have ended before that.
      Effect.catchIf(
        ({ code }) => code === "denied",
        (error) =>
          compute.elsewhereJob(job).pipe(
            // One that was cancelled ended with that right.
            Effect.filterOrFail(
              (current) => complete(current) && current.state !== "cancelled",
              () => error,
            ),
            Effect.mapError(() => error),
          ),
      ),
    );
    // The person sees it live as it is. The row is part of what the thread's agent can read.
    const kept = Effect.suspend(() => compute.hideSavedValues(threadId, output)).pipe(
      Effect.map((shown) =>
        output.length < READ_OUTPUT_CHARS
          ? shown.slice(-KEPT_OUTPUT_CHARS)
          : shown.slice(SAVED_VALUE_MAX_CHARS),
      ),
    );
    yield* ended.pipe(
      Effect.matchEffect({
        onSuccess: (current) => Effect.flatMap(kept, (shown) => settle(row, current, shown)),
        onFailure: (error) => Effect.flatMap(kept, (shown) => fail(row, unsure ?? error, shown)),
      }),
      // T3 stops. A sandbox's worker may end with it, and what it sent is nowhere else.
      Effect.onInterrupt(() =>
        output === ""
          ? Effect.void
          : kept.pipe(
              Effect.flatMap((shown) =>
                record(row, `kept:${after}`, { status: "running", output: shown }),
              ),
              Effect.ignore,
            ),
      ),
      Effect.ensuring(outputs.finish({ threadId, itemId })),
    );
    // Only now, when all that is kept of it is saved.
    yield* compute.clearElsewhere(job).pipe(
      Effect.retry({
        while: ({ code }) => code === "unavailable" || code === "busy",
        schedule: Schedule.spaced("5 seconds"),
        times: 3,
      }),
      Effect.catch(({ code, reason }) =>
        Effect.logInfo("The folder of a command elsewhere is left", { threadId, code, reason }),
      ),
    );
  });

  const carryOut = Effect.fn("ElsewhereCommands.carryOut")(function* (
    actor: ComputeActor,
    input: ComputeRunElsewhereInput,
    started: Row,
    live: Live,
  ) {
    let row = started;
    const sent = (jobId: ComputeJobId) => {
      live.jobId = jobId;
      row = { ...row, elsewhere: { ...row.elsewhere, jobId } };
      return record(row, "sent");
    };
    const onStep = Effect.fnUntraced(function* (place?: string) {
      if (place !== undefined) {
        row = { ...row, elsewhere: { ...row.elsewhere, place } };
        yield* record(row, "placed");
      }
      if (live.stopped) return yield* failure("denied", "job");
    });
    const start = yield* compute.startElsewhere(actor, { input, onStep }).pipe(
      Effect.map(({ jobId }) => ({ jobId, unsure: undefined })),
      // The answer was lost, so it may run. A job has the id of what sent it.
      Effect.catchIf(mayRun, (unsure) =>
        Effect.succeed({ jobId: ComputeJobId.make(unsure.operationId!), unsure }),
      ),
      Effect.catch((error) =>
        (live.stopped ? record(row, "ended", { status: "cancelled" }) : fail(row, error)).pipe(
          Effect.as(null),
        ),
      ),
    );
    if (!start) return;
    const { jobId, unsure } = start;
    yield* sent(jobId);
    if (live.stopped)
      yield* compute
        .cancel(itself(row.threadId), { threadId: row.threadId, jobId })
        .pipe(Effect.ignore);
    yield* follow(row, jobId, unsure);
  });

  const goOn = (row: Row, live: Live, work: Effect.Effect<void, ComputeFailure>) => {
    running.set(row.turnItemId, live);
    return work.pipe(
      Effect.catch((error) =>
        Effect.logWarning("A command elsewhere has no record of its end", {
          threadId: row.threadId,
          code: error.code,
          reason: error.reason,
        }),
      ),
      Effect.ensuring(Effect.sync(() => running.delete(row.turnItemId))),
      Effect.forkIn(scope),
    );
  };

  const run = Effect.fn("ElsewhereCommands.run")(function* (
    actor: ComputeActor,
    input: ComputeRunElsewhereInput,
  ) {
    const { threadId, command, clientRequestId } = input;
    const itemId = TurnItemId.make(
      `turn-item:elsewhere:${encodeURIComponent(threadId)}:${encodeURIComponent(clientRequestId)}`,
    );
    const answer = { threadId, itemId };
    yield* compute.authority(actor, { threadId });
    const known = yield* projections.getTurnItem(answer).pipe(Effect.mapError(unreadable));
    if (known) return answer;
    const place = yield* compute.elsewherePlace(actor, input);
    if (running.has(itemId)) return answer;
    const live: Live = { jobId: null, stopped: false };
    running.set(itemId, live);
    const row: Row = { threadId, turnItemId: itemId, command, elsewhere: { place } };
    // A caller that goes away in between must not leave a row that nothing ends.
    return yield* record(row, "started").pipe(
      Effect.tapError(() => Effect.sync(() => running.delete(itemId))),
      Effect.andThen(goOn(row, live, carryOut(actor, input, row, live))),
      Effect.as(answer),
      Effect.uninterruptible,
    );
  });

  const stop = Effect.fn("ElsewhereCommands.stop")(function* (
    actor: ComputeActor,
    { threadId, itemId }: ComputeElsewhereCommand,
  ) {
    yield* compute.authority(actor, { threadId });
    const item = yield* projections
      .getTurnItem({ threadId, itemId })
      .pipe(Effect.mapError(unreadable));
    const live = running.get(itemId);
    if (!item || !live) return;
    live.stopped = true;
    if (live.jobId) yield* compute.cancel(itself(threadId), { threadId, jobId: live.jobId });
  });

  // What ran when the server stopped goes on where it runs. What was still being sent does not.
  const recover = Effect.gen(function* () {
    for (const threadId of yield* projections.getRecoveryThreadIds("elsewhere-commands")) {
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["command_execution"],
        turnItemRunIds: [null],
        messageRoles: [],
      });
      for (const item of turnItems) {
        if (item.type !== "command_execution" || !item.elsewhere || item.status !== "running")
          continue;
        if (running.has(item.id)) continue;
        const { id: turnItemId, input: command, elsewhere } = item;
        const row: Row = {
          threadId,
          turnItemId,
          command,
          elsewhere,
          ...(item.output && { output: item.output }),
        };
        const jobId = elsewhere.jobId ?? null;
        yield* goOn(
          row,
          { jobId, stopped: false },
          jobId ? follow(row, jobId) : fail(row, failure("outcome_unknown")),
        );
      }
    }
  });
  yield* recover.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Commands elsewhere are not followed after the restart", { error }),
    ),
    Effect.forkScoped,
  );

  return ElsewhereCommands.of({ run, stop });
});

export const layer = Layer.effect(ElsewhereCommands, make);
