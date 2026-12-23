import {
  type ComputeGrantScope,
  type ComputeRunAttempt,
  type ModelSelection,
  type OrchestrationV2Run,
  PROVIDER_DISPLAY_NAMES,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { groupBy } from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { type M, msg, part, plural } from "gt-i18n";

import { stripInlineContextReferences } from "../composerEditor/inlineContextReferences.ts";
import {
  computeFailureCopy,
  computeLeftOutLabel,
  computeProviderName,
  computeShortName,
  computeWithheldLabel,
  formatMicros,
  sameComputeTarget,
} from "./compute.ts";
import { runtimeModeName } from "./computeStart.ts";
import type { ThreadStructure } from "./models.ts";
import { resolveSubagentMetadata } from "./subagentDisplay.ts";

/** Runs with details to show: over, and in a sandbox or refused one. Each with when it ended. */
export const runsWithDetails = (
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "inSandbox"> & Partial<Pick<OrchestrationV2Run, "completedAt">>
  >,
): ReadonlyMap<RunId, string> =>
  new Map(
    runs.flatMap(({ id, inSandbox, completedAt }) =>
      inSandbox && completedAt ? [[id, DateTime.formatIso(completedAt)]] : [],
    ),
  );

/**
 * Adds a row under each run whose details no row opens yet: one that ended without a reply has no
 * footer. `startOf` is the run a user message began, or undefined for any other row.
 */
export function withRunDetailRows<Row>(
  rows: ReadonlyArray<Row>,
  detailRuns: ReadonlyMap<RunId, string>,
  {
    startOf,
    footerOf,
    detailRow,
  }: {
    readonly startOf: (row: Row) => RunId | null | undefined;
    readonly footerOf: (row: Row) => RunId | null | undefined;
    readonly detailRow: (runId: RunId, endedAt: string) => Row;
  },
): ReadonlyArray<Row> {
  if (detailRuns.size === 0) return rows;
  const opened = new Set(rows.map(footerOf));
  const result: Row[] = [];
  let current: RunId | null = null;
  const end = () => {
    if (current === null || opened.has(current)) return;
    const endedAt = detailRuns.get(current);
    if (endedAt !== undefined) result.push(detailRow(current, endedAt));
  };
  for (const row of rows) {
    const started = startOf(row);
    if (started !== undefined && started !== current) {
      end();
      current = started;
    }
    result.push(row);
  }
  end();
  return result;
}

export interface StartedThread {
  readonly threadId: ThreadId;
  readonly title: string | null;
}

/** What the thread itself knows about a run: its message, its model and the threads it started. */
export interface ThreadRun {
  readonly message: string;
  readonly modelSelection: ModelSelection;
  readonly started: readonly StartedThread[];
}

export function threadRun(
  projection: Pick<ThreadStructure, "runs" | "messages" | "subagents" | "visibleTurnItems">,
  runId: RunId,
): ThreadRun | null {
  const run = projection.runs.find(({ id }) => id === runId);
  if (run === undefined) return null;
  const started = new Map<ThreadId, string | null>();
  for (const { item } of projection.visibleTurnItems)
    if (item.type === "thread_created" && item.runId === runId)
      started.set(item.targetThreadId, item.title);
  for (const { origin, childThreadId, title, ...subagent } of projection.subagents)
    if (origin === "app_owned" && childThreadId !== null && subagent.runId === runId)
      started.set(childThreadId, title);
  return {
    message: projection.messages.find(({ id }) => id === run.userMessageId)?.text ?? "",
    modelSelection: run.modelSelection,
    started: [...started].map(([threadId, title]) => ({ threadId, title })),
  };
}

export function computeRunModel(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  resolve: M,
) {
  const provider = providers?.find(({ instanceId }) => instanceId === selection.instanceId);
  return resolveSubagentMetadata({ model: null, modelSelection: selection, provider }, resolve)
    .modelLabel;
}

export type ComputeRunEnd = "done" | "failed" | "stopped" | "not_started" | "running" | "unknown";

export function computeRunEnd({
  outcome,
  endedAtMs,
}: Pick<ComputeRunAttempt, "outcome" | "endedAtMs">): ComputeRunEnd {
  switch (outcome) {
    case "succeeded":
      return "done";
    case "cancelled":
      return "stopped";
    case "denied":
      return "not_started";
    case "admitted":
      return endedAtMs === null ? "running" : "not_started";
    default:
      return outcome;
  }
}

export function computeRunEndLabel(end: ComputeRunEnd, resolve: M): string {
  switch (end) {
    case "done":
      return resolve(msg("Done"));
    case "failed":
      return resolve(msg("Failed"));
    case "stopped":
      return resolve(msg("Stopped"));
    case "not_started":
      return resolve(msg("Didn’t start"));
    case "running":
      return resolve(msg("Running"));
    case "unknown":
      return resolve(msg("Unknown"));
  }
}

export const computeRunTitle = (
  { startedAtMs }: Pick<ComputeRunAttempt, "startedAtMs">,
  formatTime: (atMs: number) => string,
  resolve: M,
) => resolve(msg`Run at ${{ time: formatTime(startedAtMs) }}`);

/** Why it failed or didn't start, where the server knows. */
export function computeRunReason(attempt: ComputeRunAttempt, resolve: M): string | null {
  if (attempt.failureCode !== undefined)
    return computeFailureCopy({ code: attempt.failureCode }, resolve);
  return attempt.outcome === "admitted" && attempt.endedAtMs !== null
    ? resolve(msg("It never reached the agent."))
    : null;
}

/** The files it started from are no longer kept, so it can't run again. */
const computeRunFilesRemoved = ({ files }: Pick<ComputeRunAttempt, "files">) =>
  files?.kind === "saved" && files.contents === "removed";

/** The sandbox run whose files and skills a new thread starts with, and which files those are. */
export const DraftFromRun = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  files: Schema.Union([
    Schema.Struct({ savedAtMs: Schema.Number }),
    Schema.Struct({ commit: Schema.String }),
  ]),
});
export type DraftFromRun = typeof DraftFromRun.Type;

/** What a draft that runs it again starts with, or null once its files are gone. */
export function computeRunAgain(
  threadId: ThreadId,
  { runId, files, policy }: Pick<ComputeRunAttempt, "runId" | "files" | "policy">,
  { message, modelSelection }: Pick<ThreadRun, "message" | "modelSelection">,
) {
  if (files === null || computeRunFilesRemoved({ files })) return null;
  const fromRun: DraftFromRun = {
    threadId,
    runId,
    files: files.kind === "commit" ? { commit: files.commit } : { savedAtMs: files.savedAtMs },
  };
  return {
    prompt: stripInlineContextReferences(message),
    modelSelection,
    runtimeMode: policy.runtimeMode,
    fromRun,
  };
}

/** Where a run that is started again gets its files, as the workspace of the new thread. */
export const computeRunAgainLabel = (
  files: { readonly savedAtMs: number } | { readonly commit: string },
  formatTime: (atMs: number) => string,
  resolve: M,
) =>
  "commit" in files
    ? resolve(msg`New sandbox · commit ${{ commit: files.commit.slice(0, 8) }}`)
    : resolve(msg`New sandbox · files of ${{ time: formatTime(files.savedAtMs) }}`);

type JobState = ComputeRunAttempt["jobs"][number]["state"];

function jobsLabel(kind: ComputeRunAttempt["jobs"][number]["kind"], count: number, resolve: M) {
  switch (kind) {
    case "exec":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} command`, other: part`${{ count }} commands` })}`,
      );
    case "test":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} test`, other: part`${{ count }} tests` })}`,
      );
    case "git":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} Git command`, other: part`${{ count }} Git commands` })}`,
      );
    case "terminal":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} terminal`, other: part`${{ count }} terminals` })}`,
      );
    case "service":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} service`, other: part`${{ count }} services` })}`,
      );
  }
}

function jobStateLabel(state: JobState, resolve: M): string | null {
  switch (state) {
    case "succeeded":
      return null;
    case "failed":
      return resolve(msg({ context: "how a command ended" })`failed`);
    case "cancelled":
    case "cancel_requested":
      return resolve(msg({ context: "how a command ended" })`stopped`);
    case "not_started":
      return resolve(msg({ context: "how a command ended" })`didn’t start`);
    case "unknown":
      return resolve(msg({ context: "how a command ended" })`end unknown`);
    default:
      return resolve(msg({ context: "how a command ended" })`still running`);
  }
}

/** One line per kind and end, such as "1 test (failed)". */
function jobLines(jobs: ComputeRunAttempt["jobs"], resolve: M): string[] {
  const groups = groupBy(jobs, ({ kind, state }) => `${kind}:${jobStateLabel(state, resolve)}`);
  return Object.values(groups).map((group) => {
    const [{ kind, state }] = group;
    const label = jobsLabel(kind, group.length, resolve);
    const end = jobStateLabel(state, resolve);
    return end === null ? label : `${label} (${end})`;
  });
}

function grantLabel(
  scope: ComputeGrantScope,
  own: ComputeRunAttempt["target"],
  resolve: M,
): string | null {
  switch (scope.kind) {
    case "create":
      return resolve(msg("Create sandboxes"));
    case "sandbox":
      return sameComputeTarget(scope.target, own) ? null : resolve(msg("Use another sandbox"));
    case "raw": {
      const machine = scope.target.name;
      if (scope.deploy)
        return scope.deploy.command === undefined
          ? resolve(msg`Put files on ${{ machine }}`)
          : resolve(msg`Put files on ${{ machine }} and run a command there`);
      if (scope.operations.includes("exec")) return resolve(msg`Run commands on ${{ machine }}`);
      return scope.operations.includes("write")
        ? resolve(msg`Read and change files on ${{ machine }}`)
        : resolve(msg`Read files on ${{ machine }}`);
    }
  }
}

const NAMED_WITHHELD = 8;

function filesLabel(
  files: NonNullable<ComputeRunAttempt["files"]>,
  formatTime: (atMs: number) => string,
  resolve: M,
) {
  if (files.kind === "commit") return resolve(msg`Commit ${{ commit: files.commit.slice(0, 8) }}`);
  const time = formatTime(files.savedAtMs);
  const count = files.changed;
  return count === 0
    ? resolve(msg`Saved ${{ time }}`)
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`Saved ${{ time }}, ${{ count }} uncommitted file`,
            other: part`Saved ${{ time }}, ${{ count }} uncommitted files`,
          },
        )}`,
      );
}

function filesRow(
  files: NonNullable<ComputeRunAttempt["files"]>,
  formatTime: (atMs: number) => string,
  resolve: M,
) {
  const { withheld, withheldCount, leftOut } = files;
  return {
    lines: [filesLabel(files, formatTime, resolve)],
    warnings: [
      ...(leftOut ? [computeLeftOutLabel(leftOut, resolve)] : []),
      ...(withheldCount === 0
        ? []
        : [
            computeWithheldLabel(
              withheldCount,
              withheld.slice(0, NAMED_WITHHELD).map(({ path }) => path),
              resolve,
            ),
          ]),
    ],
  };
}

export interface ComputeRunRow {
  readonly label: string;
  readonly lines: readonly string[];
  readonly warnings?: readonly string[];
  /** What can be opened from this row, while it is kept. */
  readonly file?: "instructions" | "log";
  readonly started?: readonly StartedThread[];
}

/** What there is to say about an attempt, a row without a value left out. */
export function computeRunRows(
  attempt: ComputeRunAttempt,
  {
    formatTime,
    model,
    started = [],
  }: {
    readonly formatTime: (atMs: number) => string;
    readonly model: string | null;
    readonly started?: readonly StartedThread[];
  },
  resolve: M,
): readonly ComputeRunRow[] {
  const { runtime, skills, files, costMicros, endedAtMs, instructions, log } = attempt;
  const removed = resolve(msg("Removed"));
  const provider = computeProviderName(runtime.provider, resolve);
  const allowed = attempt.grants.flatMap(
    (scope) => grantLabel(scope, attempt.target, resolve) ?? [],
  );
  const rows: readonly ComputeRunRow[] = [
    {
      label: resolve(msg("Took")),
      lines: [
        ...(endedAtMs === null || computeRunEnd(attempt) === "not_started"
          ? []
          : [formatDuration(endedAtMs - attempt.startedAtMs, resolve)]),
        ...(attempt.restarts ?? []).map(({ startedAtMs }) =>
          resolve(msg`Restarted ${{ time: formatTime(startedAtMs) }} with a different setup`),
        ),
      ],
    },
    {
      label: resolve(msg("Ran in")),
      lines: [
        ...(attempt.sandboxName === undefined ? [] : [computeShortName(attempt.sandboxName)]),
        attempt.machineName === undefined
          ? provider
          : resolve(msg`${{ provider }} on ${{ machine: attempt.machineName }}`),
      ],
    },
    {
      label: resolve(msg("Agent")),
      lines: [
        `${PROVIDER_DISPLAY_NAMES[runtime.driver] ?? runtime.driver} ${runtime.harnessVersion}`,
        ...(model === null ? [] : [model]),
      ],
    },
    {
      label: resolve(msg("Files")),
      ...(files ? filesRow(files, formatTime, resolve) : { lines: [] }),
    },
    {
      label: resolve(msg("Instructions")),
      ...(instructions === undefined
        ? { lines: [] }
        : instructions === "removed"
          ? { lines: [removed] }
          : { lines: [resolve(msg("Yours and the project’s"))], file: "instructions" }),
    },
    {
      label: resolve(msg("Skills")),
      lines: [
        skills === null
          ? resolve(msg("None"))
          : resolve(
              msg`${{ count: skills.selection.length }} from ${{ repository: skills.repository }} at ${{ commit: skills.commit.slice(0, 7) }}`,
            ),
      ],
    },
    {
      label: resolve(msg("Allowed")),
      lines: [runtimeModeName(attempt.policy.runtimeMode, resolve), ...new Set(allowed)],
    },
    { label: resolve(msg("Started")), lines: jobLines(attempt.jobs, resolve), started },
    { label: resolve(msg("Saved values used")), lines: attempt.savedValues ?? [] },
    {
      label: resolve(msg("Cost")),
      lines:
        costMicros === null
          ? []
          : [
              costMicros === 0
                ? resolve(msg("Nothing extra"))
                : resolve(msg`${{ cost: formatMicros(costMicros) }} for the sandbox`),
            ],
    },
    {
      label: resolve(msg("Agent’s log")),
      ...(log === undefined
        ? { lines: [] }
        : log === "removed"
          ? { lines: [removed] }
          : { lines: [formatBytes(log.sizeBytes)], file: "log" }),
    },
  ];
  return rows.filter(({ lines, started }) => lines.length > 0 || (started?.length ?? 0) > 0);
}
