import { expect, it } from "vite-plus/test";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { BufferSync, type BufferSendOutcome } from "./codeIntelEditing.ts";

it("names the requested snapshot while an earlier edit is still syncing", async () => {
  const first = Promise.withResolvers<BufferSendOutcome>();
  const revisions: string[] = [];
  const sync = new BufferSync("", async (_, revision) => {
    revisions.push(revision);
    return revisions.length === 1 ? first.promise : "synced";
  });
  const insert = (character: number, text: string) => {
    const start = { line: 0, character };
    return [{ range: { start, end: start }, text }];
  };
  sync.change("a", insert(0, "a"));
  sync.change("ab", insert(1, "b"));
  expect(sync.revisionFor("ab")).toBe(fileContentRevision("ab"));
  expect(sync.revisionFor("a")).toBe(fileContentRevision("a"));
  first.resolve("synced");
  await sync.settled();
  expect(revisions).toEqual([fileContentRevision("a"), fileContentRevision("ab")]);
});
