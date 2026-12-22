// oxlint-disable effecttsgo/node-builtin-import -- These cases need real Git repositories, modes and links.
import {
  ComputeOperationId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ComputeBinding,
  type ComputeRunRecord,
  type ComputeWorkspaceCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { JobUser } from "./Git.ts";
import { makeGuestWorkspace } from "./GuestWorkspace.ts";

export const scratch = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guest-"))),
  ),
  (path) =>
    Effect.sync(() => {
      // Installed skill folders are read-only, and some folders closed, even to their owner.
      NodeChildProcess.execFileSync("chmod", ["-R", "u+rwx", path]);
      NodeFS.rmSync(path, { recursive: true, force: true });
    }),
);

export const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" } },
  );

export const write = (root: string, path: string, content: string | Uint8Array) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, path), content);
};
export const text = (root: string, path: string) =>
  NodeFS.readFileSync(NodePath.join(root, path), "utf8");
export const exists = (root: string, path: string) => NodeFS.existsSync(NodePath.join(root, path));

export function worker(
  stateDir: string,
  roots: readonly string[],
  thread = "thread-a",
  id = "work-a",
  user?: JobUser,
) {
  const guest = makeGuestWorkspace({
    stateDir,
    skillsDir: NodePath.join(stateDir, "skills"),
    attachmentsDir: NodePath.join(stateDir, "attachments"),
  });
  const request = {
    version: 1 as const,
    operationId: ComputeOperationId.make("operation"),
    target: { targetId: ComputeTargetId.make("target"), generation: 1 },
    context: {
      threadId: ThreadId.make(thread),
      bindingRevision: 1,
      policyRevision: 1,
      workspaceId: ComputeWorkspaceId.make(id),
      roots: [...roots],
    },
  };
  return {
    send: (command: ComputeWorkspaceCommand) => guest.workspace({ ...request, command }, user),
    readSkill: (operation: Parameters<typeof guest.skill>[1]) =>
      guest.skill(request.context, operation),
  };
}
export type Worker = ReturnType<typeof worker>;

export function repository(root: string) {
  NodeFS.mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "feature/work");
  write(root, ".gitignore", "ignored/\nlocal.env.txt\n");
  write(root, ".gitattributes", "*.txt text eol=crlf\n");
  write(root, "both.txt", "one\r\n");
  write(root, "gone.txt", "staged deletion\r\n");
  write(root, "lost.txt", "unstaged deletion\r\n");
  write(root, "run.sh", "echo hi\n");
  write(root, "same.txt", "same\r\n");
  write(root, "folder/only.md", "folder\n");
  write(root, ".env", "TOKEN=committed-secret\n");
  git(root, "add", "-Af", ".");
  git(root, "commit", "-qm", "first");
  write(root, "same.txt", "same again\r\n");
  git(root, "commit", "-qam", "second");
}

export const status = (root: string) => git(root, "status", "--porcelain=v2", "--branch", "-z");

export const bindingOf = (
  threadId: ThreadId,
  changes: Partial<ComputeBinding> = {},
): ComputeBinding => ({
  threadId,
  workspaceId: ComputeWorkspaceId.make("work-a"),
  target: { targetId: ComputeTargetId.make("target"), generation: 1 },
  roots: ["/work"],
  revision: 1,
  state: "bound",
  provider: "sbx",
  environmentId: EnvironmentId.make("main"),
  policyRevision: 1,
  skillDigest: null,
  snapshotDigest: null,
  ...changes,
});

export const sandboxBinding = (threadId: ThreadId) => ({
  threadId,
  revision: 1,
  binding: bindingOf(threadId),
});

/** An admitted run of a thread bound with `bindingOf`. */
export const runOf = (
  threadId: ThreadId,
  changes: Partial<ComputeRunRecord> = {},
): ComputeRunRecord => {
  const { target, workspaceId, provider, revision } = bindingOf(threadId);
  return {
    threadId,
    runId: RunId.make("run"),
    attemptId: RunAttemptId.make("attempt"),
    target,
    bindingRevision: revision,
    workspaceId,
    workspaceRevision: 1,
    checkpointId: null,
    snapshotDigest: null,
    instructionsDigest: null,
    skills: null,
    runtime: {
      provider,
      adapterVersion: "1",
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      harnessVersion: "1",
    },
    policy: {
      revision: 1,
      runtimeMode: "full-access",
      interactionMode: "default",
      grantRevisions: [],
      digest: "a".repeat(64),
    },
    jobs: [],
    startedAtMs: 1,
    endedAtMs: null,
    costMicros: null,
    outcome: "admitted",
    ...changes,
  };
};
