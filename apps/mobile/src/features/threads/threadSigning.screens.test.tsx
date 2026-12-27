import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  type RosterKey,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { childApprovalResponse } from "./ChildThreadApprovals";
import { queuedEditSigningBlock } from "./ThreadQueueControl";
import { sideChatTurnContent } from "./useStartSideChat";

const environmentId = EnvironmentId.make("remote");
const projectId = ProjectId.make("project");
const date = "2026-12-25T12:34:00.000Z";
const fingerprint = "A".repeat(40);
const trusted: RosterKey = {
  role: "person",
  github: ["alice"],
  person: "Alice",
  fingerprint,
  publicKey: "public",
  pinnedAt: date,
  manuallyPinned: true,
};
const ready = {
  status: "ready",
  state: {
    supported: true,
    biometricAvailable: false,
    pendingProofs: [],
    defaultFingerprint: "B".repeat(40),
    projectKeyOverrides: { [JSON.stringify([environmentId, projectId])]: fingerprint },
    keys: [
      {
        fingerprint,
        keyId: fingerprint.slice(-16),
        person: "Alice",
        github: "Alice",
        publicKey: "public",
        requireAuthentication: false,
        createdAt: date,
      },
    ],
  },
} as const;

it("requires a loaded and trusted project key only on signed-only queues", () => {
  const strict = { strict: true, environmentId, projectId, roster: { keys: [trusted] } };
  const loading = { status: "loading", state: null } as const;
  expect(queuedEditSigningBlock({ ...strict, keys: ready })).toBeNull();
  expect(queuedEditSigningBlock({ ...strict, keys: loading })).not.toBeNull();
  expect(queuedEditSigningBlock({ ...strict, keys: ready, projectId: undefined })).not.toBeNull();
  expect(queuedEditSigningBlock({ ...strict, keys: ready, roster: null })).not.toBeNull();
  expect(
    queuedEditSigningBlock({ ...strict, strict: false, keys: loading, roster: null }),
  ).toBeNull();
});

it.each([
  { removedAt: date },
  { role: "agent" as const },
  { github: ["bob"] },
  { fingerprint: fingerprint.slice(-16) },
])("blocks strict edits on an ineligible roster entry %o", (change) => {
  expect(
    queuedEditSigningBlock({
      strict: true,
      environmentId,
      projectId,
      keys: ready,
      roster: { keys: [{ ...trusted, ...change }] },
    }),
  ).not.toBeNull();
});

it("signs child approvals with the child's project and original request", () => {
  const options = [{ decision: "accept", label: "Run checks", warning: "Check branch" }] as const;
  const pushHooks = { branch: "feature", files: ["pre-push"], commands: [] };
  const response = childApprovalResponse(
    {
      thread: { environmentId, threadId: ThreadId.make("child") },
      title: "Child",
      projectId,
      approval: {
        requestId: RuntimeRequestId.make("request"),
        requestKind: "command",
        detail: "Run git hooks?",
        createdAt: date,
        title: "Push",
        options,
        pushHooks,
        fullAccessOverride: "ask_rule",
        responseCapability: "live",
      },
    },
    "accept",
  );
  expect(response).toEqual({
    environmentId,
    input: {
      threadId: "child",
      projectId,
      requestId: "request",
      decision: "accept",
      approval: {
        requestKind: "command",
        title: "Push",
        prompt: "Run git hooks?",
        options,
        pushHooks,
        fullAccessOverride: "ask_rule",
      },
    },
  });
});

it.each([true, false])(
  "keeps signing fields out of the side-chat message (explicit project: %s)",
  (explicit) => {
    const signing = {
      attachmentHashes: async () => ({}),
      answers: [{ id: "previous" }],
      signingFingerprint: fingerprint,
    };
    const input = sideChatTurnContent(
      {
        text: "Question",
        titleSeed: "Question",
        attachments: [],
        ...signing,
        ...(explicit ? { projectId: ProjectId.make("original") } : {}),
      },
      projectId,
      MessageId.make("new-id"),
    );
    expect(input).toEqual({
      projectId: explicit ? "original" : projectId,
      ...signing,
      titleSeed: "Question",
      message: { messageId: "new-id", role: "user", text: "Question", attachments: [] },
    });
  },
);
