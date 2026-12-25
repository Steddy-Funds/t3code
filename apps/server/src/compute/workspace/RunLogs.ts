import type { RunAttemptId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { maskAppKeysIn } from "../../observability/maskAppKeys.ts";
import { digest } from "../Core.ts";

/** The harness' own transcripts of sandbox runs. They stay on this machine. */
export const runLogs = (stateDir: string) => `${stateDir}/compute/runs`;
/** Hashed, since an attempt's id can be too long for a file name and hold what Windows refuses. */
export const runLogName = (attemptId: RunAttemptId) => `${digest(attemptId)}.jsonl`;

export interface RunLog {
  /** From here on, lines belong to this attempt. */
  readonly begin: (attemptId: RunAttemptId) => Effect.Effect<void>;
  readonly append: (entries: ReadonlyArray<unknown>) => Effect.Effect<void>;
}

/** A failed write costs lines of the log, never the run. */
export function makeRunLog(fileSystem: FileSystem.FileSystem, stateDir: string): RunLog {
  const directory = runLogs(stateDir);
  let file: string | undefined;
  const append: RunLog["append"] = (entries) =>
    Effect.suspend(() => {
      if (file === undefined) return Effect.void;
      const lines = entries.map((entry) => `${maskAppKeysIn(JSON.stringify(entry))}\n`).join("");
      return fileSystem.writeFileString(file, lines, { flag: "a", mode: 0o600 });
    }).pipe(
      Effect.catch((error) => Effect.logWarning("A sandbox run's log is incomplete", { error })),
    );
  return {
    append,
    begin: (attemptId) =>
      Effect.suspend(() => {
        file = `${directory}/${runLogName(attemptId)}`;
        return fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
      }).pipe(Effect.ignore, Effect.andThen(append([]))),
  };
}
