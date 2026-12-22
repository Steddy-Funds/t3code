import { type ScheduledTask, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { ComputeService } from "./ComputeService.ts";
import { fingerprint } from "./Core.ts";

export const scheduledGate = Effect.fn("ComputeService.scheduledGate")(
  function* (service: ComputeService["Service"], task: ScheduledTask, script: string) {
    if (!task.threadId) return null;
    const threadId = ThreadId.make(task.threadId);
    const actor = { kind: "scheduled" as const, taskId: task.id, threadId };
    const { binding } = yield* service.binding(actor, { threadId });
    if (!binding) return null;
    if (binding.state !== "bound" || !binding.roots[0])
      return "The sandbox is not ready for the scheduled gate.";
    const result = yield* service.dispatch(actor, {
      threadId,
      bindingRevision: binding.revision,
      clientRequestId: fingerprint([task.id, task.createdAt, task.nextRunAt, "gate"]),
      operation: { kind: "exec", cwd: binding.roots[0], command: script, timeoutMs: 60_000 },
    });
    if (result.kind !== "job") return "The sandbox gate did not start.";
    let exit = result.job.exit;
    if (!exit) {
      const end = yield* service
        .jobEvents(actor, { threadId, jobId: result.job.jobId, after: 0 })
        .pipe(
          Stream.filter((event) => event.kind === "exit"),
          Stream.runHead,
          Effect.timeoutOption("65 seconds"),
        );
      exit = Option.getOrNull(Option.flatten(end))?.exit ?? null;
    }
    if (!exit) return "The sandbox gate did not confirm exit.";
    return exit.exitCode === 0 && exit.signal === null ? "passed" : "skipped";
  },
  Effect.catch((error) => Effect.succeed(`The sandbox gate could not run (${error.code}).`)),
);
