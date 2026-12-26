import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  ThreadId,
  RunId,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import { RpcSchema } from "effect/rpc";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { v2ShellSnapshot, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import { applyShellStreamEvent } from "../state/shellReducer.ts";
import { WsRpcClientGroup } from "./clientGroup.ts";

const shellSuccess = WsRpcClientGroup.requests.get(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
)!.successSchema;
if (!RpcSchema.isStreamSchema(shellSuccess)) throw new Error("subscribeShell must stream");
// The chunk decoder RpcClient derives from the rpc's stream schema.
const decodeChunk = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NonEmptyArray(shellSuccess.success)),
);
const threadCodec = Schema.toCodecJson(OrchestrationV2ThreadShell);
const encodeThread = Schema.encodeSync(threadCodec);
const decodeThread = Schema.decodeUnknownSync(threadCodec);

// A fresh object per call, like each socket message.
const wireThread = (thread: Partial<OrchestrationV2ThreadShell>) =>
  structuredClone(encodeThread({ ...v2ThreadShell, ...thread }));

function decodeThreadUpdated(thread: unknown) {
  const [item] = decodeChunk([{ kind: "thread.updated", sequence: 1, location: "active", thread }]);
  return Predicate.hasProperty(item, "thread") ? item.thread : undefined;
}

describe("WsRpcClientGroup shell stream", () => {
  it("reuses the decoded thread only while the payload is identical and valid", () => {
    const id = ThreadId.make("thread-remembered");
    const first = decodeThreadUpdated(wireThread({ id }));
    expect(first).toEqual(decodeThread(wireThread({ id })));
    expect(decodeThreadUpdated(wireThread({ id }))).toBe(first);

    const renamed = decodeThreadUpdated(wireThread({ id, title: "Renamed" }));
    expect(renamed).not.toBe(first);
    expect(renamed).toEqual(decodeThread(wireThread({ id, title: "Renamed" })));

    expect(() => decodeThreadUpdated({ id })).toThrow();
  });

  it("decodes synchronized markers with and without throughSequence", () => {
    expect(
      decodeChunk([{ kind: "synchronized" }, { kind: "synchronized", throughSequence: 10_900 }]),
    ).toEqual([{ kind: "synchronized" }, { kind: "synchronized", throughSequence: 10_900 }]);
  });

  it("carries pauses and completed subagents through compact snapshots and patches", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
    const roundTrip = (item: OrchestrationV2ShellStreamItem) =>
      Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item))));
    const threadPause = {
      cutRunId: RunId.make("paused-run"),
      causes: [
        {
          type: "load" as const,
          id: "pause-1",
          at: "2026-12-01T00:00:00.000Z",
          reason: { rule: "loadPerCore", value: 4, threshold: 3, shareOfLoad: 0.8 },
          containersPaused: [],
        },
      ],
    };
    const thread = { ...v2ThreadShell, nativeSubagentsCompleted: 1, pause: threadPause };
    const start = roundTrip({
      kind: "snapshot",
      compactShell: true,
      idTable: true,
      snapshot: { ...v2ShellSnapshot, snapshotSequence: 1, threads: [thread] },
    });
    if (start.kind !== "snapshot") throw new Error("expected snapshot");
    expect(start.snapshot.threads[0]).toMatchObject({
      pause: threadPause,
      nativeSubagentsCompleted: 1,
    });
    const resume = roundTrip({
      kind: "thread.patched",
      sequence: 2,
      location: "active",
      threadId: thread.id,
      patch: { nativeSubagentsCompleted: 2, pause: null },
    });
    if (resume.kind !== "thread.patched") throw new Error("expected patch");
    const resumed = applyShellStreamEvent(start.snapshot, resume);
    expect(resumed.threads[0]).toMatchObject({ nativeSubagentsCompleted: 2, pause: null });
    const pause = roundTrip({
      ...resume,
      sequence: 3,
      patch: { pause: threadPause, nativeSubagentsCompleted: 0 },
    });
    if (pause.kind !== "thread.patched") throw new Error("expected pause");
    const paused = applyShellStreamEvent(resumed, pause);
    expect(paused.threads[0]).toMatchObject({ nativeSubagentsCompleted: 0, pause: threadPause });
    const legacy = roundTrip({
      kind: "thread.updated",
      compactShell: true,
      location: "active",
      sequence: 4,
      thread: v2ThreadShell,
    });
    if (legacy.kind !== "thread.updated") throw new Error("expected update");
    const replaced = applyShellStreamEvent(paused, legacy);
    expect(replaced.threads[0]?.pause).toBeUndefined();
    expect(replaced.threads[0]?.nativeSubagentsCompleted).toBeUndefined();
  });

  it("decodes compact shell snapshots, compact thread.updated with reuse, thread.patched, and cursor", () => {
    const streamItemCodec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
    const encodeStreamItem = Schema.encodeSync(streamItemCodec);
    const decodeStreamItem = Schema.decodeUnknownSync(streamItemCodec);
    const id = ThreadId.make("thread-compact-client-group");
    const active: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id,
      lineage: { ...v2ThreadShell.lineage, rootThreadId: id },
      runningSubagentCount: 2,
    };
    const owedZero: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("thread-compact-zero"),
      lineage: { ...v2ThreadShell.lineage, rootThreadId: ThreadId.make("thread-compact-zero") },
      runningSubagentCount: 0,
    };

    const makeSnapshotWire = () =>
      JSON.parse(
        JSON.stringify(
          encodeStreamItem({
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 7,
              threads: [active, owedZero],
            },
            compactShell: true,
            idTable: true,
          }),
        ),
      );
    const snapshotWire = makeSnapshotWire();
    expect(snapshotWire.compactShell).toBe(true);
    expect(Array.isArray(snapshotWire.ids)).toBe(true);
    const [decodedSnapshot] = decodeChunk([snapshotWire]);
    const expectedSnapshot = decodeStreamItem(makeSnapshotWire());
    expect(decodedSnapshot).toEqual(expectedSnapshot);
    if (expectedSnapshot.kind !== "snapshot") throw new Error("expected snapshot");
    expect(expectedSnapshot.snapshot.threads[0]?.runningSubagentCount).toBe(2);
    expect(expectedSnapshot.snapshot.threads[1]?.runningSubagentCount).toBe(0);

    const compactUpdateWire = () =>
      JSON.parse(
        JSON.stringify(
          encodeStreamItem({
            kind: "thread.updated",
            sequence: 8,
            location: "active",
            thread: active,
            compactShell: true,
          }),
        ),
      );
    const firstWire = compactUpdateWire();
    expect(firstWire.compactShell).toBe(true);
    const [firstUpdate] = decodeChunk([firstWire]);
    const [secondUpdate] = decodeChunk([compactUpdateWire()]);
    expect(firstUpdate).toEqual(decodeStreamItem(compactUpdateWire()));
    expect(Predicate.hasProperty(firstUpdate, "thread") ? firstUpdate.thread : undefined).toBe(
      Predicate.hasProperty(secondUpdate, "thread") ? secondUpdate.thread : undefined,
    );

    expect(
      decodeChunk([
        {
          kind: "thread.patched",
          sequence: 9,
          location: "active",
          threadId: id,
          patch: { runningSubagentCount: 0 },
        },
        { kind: "cursor", sequence: 10 },
      ]),
    ).toEqual([
      {
        kind: "thread.patched",
        sequence: 9,
        location: "active",
        threadId: id,
        patch: { runningSubagentCount: 0 },
      },
      { kind: "cursor", sequence: 10 },
    ]);
  });
});
