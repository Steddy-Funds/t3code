import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { RunId } from "./baseSchemas.ts";
import { OrchestrationV2ThreadPause, withStoredLoadPause } from "./threadPause.ts";

const Stored = withStoredLoadPause(
  Schema.Struct({
    title: Schema.String,
    pause: Schema.optional(Schema.NullOr(OrchestrationV2ThreadPause)),
  }),
);
const read = Schema.decodeUnknownSync(Stored);
const write = Schema.encodeSync(Stored);

const load = {
  reason: { rule: "loadPerCore", value: 4, threshold: 3, shareOfLoad: 0.8 },
  containersPaused: [{ id: "container:busy", dockerHost: "unix:///var/run/docker.sock" }],
};
const at = "2026-12-01T00:00:00.000Z";
const byEarlierRelease = { runId: "run:1", episodeId: "episode:1", pausedAt: at, ...load };
const loadCause = { type: "load" as const, id: "episode:1", at, ...load };
const budgetCause = { type: "budget" as const, id: "budget:1", at };
const cutRunId = RunId.make("run:1");

describe("a stored thread", () => {
  it("reads an earlier release's load pause as a cause, and reading it again changes nothing", () => {
    const thread = read({ title: "t", loadPause: byEarlierRelease });
    expect(thread).toEqual({ title: "t", pause: { cutRunId: "run:1", causes: [loadCause] } });
    expect(read(write(thread))).toEqual(thread);
    expect(write(read(write(thread)))).toEqual(write(thread));
  });

  it.each([[{ title: "t" }], [{ title: "t", loadPause: null }]])(
    "reads %j as not paused",
    (row) => {
      expect(read(row)).toEqual({ title: "t" });
    },
  );

  it.each([
    ["load", { cutRunId, causes: [loadCause] }, byEarlierRelease],
    ["load and budget", { cutRunId, causes: [budgetCause, loadCause] }, byEarlierRelease],
    ["budget", { cutRunId, causes: [budgetCause] }, undefined],
    ["nothing", null, undefined],
  ] as const)("leaves an earlier release the load pause it can end (%s)", (_name, pause, left) => {
    const stored = write({ title: "t", pause }) as { readonly loadPause?: unknown };
    expect(stored.loadPause).toEqual(left);
    expect(read(stored)).toEqual({ title: "t", pause });
  });

  it("takes the pause of a thread an earlier release ended the load pause of", () => {
    const { pause: _dropped, ...rewritten } = write({
      title: "t",
      pause: { cutRunId, causes: [loadCause] },
    }) as Record<string, unknown>;
    expect(read({ ...rewritten, loadPause: null })).toEqual({ title: "t" });
  });
});
