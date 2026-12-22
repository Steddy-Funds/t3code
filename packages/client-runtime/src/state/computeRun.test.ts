import { ComputeRunAttempt, ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { computeRunAgain, computeRunRows } from "./computeRun.ts";

const digest = "a".repeat(64);
const commit = "3ac9017".padEnd(40, "0");
const target = { targetId: "target-1", generation: 1 };

const attempt = Schema.decodeSync(ComputeRunAttempt)({
  target,
  bindingRevision: 1,
  workspaceId: "workspace-1",
  workspaceRevision: 1,
  snapshotDigest: digest,
  instructionsDigest: digest,
  skills: { repository: "my-org/skills", commit, selection: ["a", "b"], digest },
  runtime: {
    provider: "sbx",
    adapterVersion: "1",
    driver: "claudeAgent",
    instanceId: "claudeAgent",
    harnessVersion: "2.1.90",
  },
  policy: {
    revision: 1,
    runtimeMode: "full-access",
    interactionMode: "default",
    grantRevisions: [],
    digest,
  },
  startedAtMs: 1_000,
  threadId: "thread-1",
  runId: "run-1",
  attemptId: "attempt-1",
  checkpointId: null,
  endedAtMs: 6_600,
  costMicros: 0,
  outcome: "succeeded",
  machineName: "my-server",
  files: {
    kind: "saved",
    savedAtMs: 900,
    changed: 3,
    withheld: Array.from({ length: 9 }, (_, index) => ({ root: 0, path: `.env.${index}` })),
    withheldCount: 120,
    contents: "removed",
  },
  grants: [
    { kind: "sandbox", target, roots: ["/home/t3-job"], operations: ["exec"] },
    { kind: "create", adapterId: "sbx", products: ["small"] },
  ],
  jobs: [
    { jobId: "job-1", kind: "test", state: "failed", startedAtMs: 1, endedAtMs: 2 },
    { jobId: "job-2", kind: "test", state: "succeeded", startedAtMs: 1, endedAtMs: 2 },
    { jobId: "job-3", kind: "test", state: "failed", startedAtMs: 1, endedAtMs: 2 },
  ],
  log: "removed",
});

const rows = (value: ComputeRunAttempt) =>
  Object.fromEntries(
    computeRunRows(value, { formatTime: (atMs) => `t${atMs}`, model: "Opus" }, mSource).map(
      ({ label, lines, warnings, file }) => [label, { lines, warnings, file }],
    ),
  );

it("tells a run by its record, and leaves out what the record doesn't hold", () => {
  const shown = rows(attempt);
  expect(shown.Took?.lines).toEqual(["5.6s"]);
  expect(shown["Ran in"]?.lines).toEqual(["Docker Sandboxes on my-server"]);
  expect(shown.Files?.lines).toEqual(["Saved t900, 3 uncommitted files"]);
  expect(shown.Files?.warnings).toEqual([expect.stringContaining(".env.7 and 112 more")]);
  expect(shown.Skills?.lines).toEqual(["2 from my-org/skills at 3ac9017"]);
  // Its own sandbox goes without saying.
  expect(shown.Allowed?.lines).toEqual(["Full access", "Create sandboxes"]);
  expect(shown.Started?.lines).toEqual(["2 tests (failed)", "1 test"]);
  expect(shown.Cost?.lines).toEqual(["Nothing extra"]);
  expect(shown["Agent’s log"]).toEqual({
    lines: ["Removed"],
    warnings: undefined,
    file: undefined,
  });
  expect(shown).not.toHaveProperty("Instructions");
});

it("runs again with the run's own permissions, and only while its files are kept", () => {
  const run = {
    message: "Fix the build",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  };
  const { threadId, runId } = attempt;
  expect(computeRunAgain(threadId, attempt, run)).toBeNull();
  const kept = Schema.decodeSync(ComputeRunAttempt)({
    ...Schema.encodeSync(ComputeRunAttempt)(attempt),
    files: { kind: "commit", commit },
  });
  expect(computeRunAgain(threadId, kept, run)).toMatchObject({
    prompt: "Fix the build",
    runtimeMode: "full-access",
    fromRun: { threadId, runId, files: { commit } },
  });
});
