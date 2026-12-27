import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { makeThreadFixture } from "~/test-fixtures";
import { fireAttentionItems } from "./attention";
import type { FireEntry } from "./outboxAdapter";

const environmentId = EnvironmentId.make("office");
const at = "2026-12-26T15:00:00.000Z";

function localEntry(id: string, fields: Partial<FireEntry> = {}): FireEntry {
  return {
    id,
    environmentId,
    rev: 1,
    state: "waiting",
    createdAt: at,
    updatedAt: at,
    pictures: [],
    input: {
      commandId: CommandId.make(id),
      threadId: ThreadId.make(id),
      messageId: MessageId.make(id),
      text: id,
      firedAt: at,
      attachments: [],
    },
    ...fields,
  };
}

it("counts a local send only once across acknowledgements and keeps deleted items and drafts out", () => {
  const shell = makeThreadFixture({ environmentId, id: ThreadId.make("received") });
  const thread = {
    ...shell,
    source: {
      ...shell.source,
      status: "failed" as const,
      fired: { messageId: MessageId.make("received"), firedAt: at, deliveries: [] },
    },
  };
  const entries = [
    localEntry("Ask the import checker"),
    localEntry("Already fired", { state: "sending", input: localEntry("received").input }),
    localEntry("Draft", { state: "draft" }),
    localEntry("Removed", { deletedAt: at }),
    localEntry("Refused", { sendError: "This thread is no longer available." }),
    localEntry("Locked", { state: "not_signed", signingError: "Keychain is locked." }),
    localEntry("Unsigned", { state: "not_signed", signedOnly: { reason: "unsigned" } }),
  ];
  const { waiting, stuck } = fireAttentionItems(entries, [thread, thread]);
  expect(waiting.map((item) => item.key)).toEqual(["Ask the import checker"]);
  expect(stuck).toMatchObject([
    { type: "list-fired-thread", source: { id: "received" } },
    { key: "Refused" },
    { key: "Locked" },
    { key: "Unsigned" },
  ]);
});
