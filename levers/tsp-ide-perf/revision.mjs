import * as NodeAssert from "node:assert/strict";
import { large, report } from "./common.mjs";
import { BufferSync } from "../../packages/client-runtime/src/state/codeIntelEditing.ts";
import { fileContentRevision } from "../../packages/shared/src/fileContentRevision.ts";

const samples = [];
const sent = [];
const sync = new BufferSync(large, async (_, revision) => {
  sent.push(revision);
  return "synced";
});
const caret = { line: 4999, character: 0 };
const change = { text: "x", range: { start: caret, end: caret } };
const end = large.lastIndexOf("\n") + 1;
let text = large;
for (let i = 0; i < 70; i++) {
  const previous = text;
  text = text.slice(0, end) + "x" + text.slice(end);
  const start = process.threadCpuUsage();
  sync.change(text, [change]);
  const revision = sync.revisionFor?.(text) ?? fileContentRevision(text);
  const elapsed = process.threadCpuUsage(start);
  if (i >= 20) samples.push((elapsed.user + elapsed.system) / 1000);
  await sync.settled();
  NodeAssert.equal(revision, sent.at(-1));
  if (sync.revisionFor) NodeAssert.equal(sync.revisionFor(previous), fileContentRevision(previous));
}
report("5k lines, sync plus completion revision", samples, "ms thread CPU");
console.log("sync calls", sent.length);
