import {
  MAIL_ICON_MAX_BYTES,
  type MailProjectIcon,
  type MailSender,
  type MailThreadRef,
  nextMailboxParentThreadId,
  type Project,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { projectIconAsset } from "../assets/AssetAccess.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { iconTypeOf } from "./mailIcon.ts";
import type { MailCaller } from "./MailOutbox.ts";

const imageOf = Effect.fn("mailSender.imageOf")(function* (project: Project) {
  const fileSystem = yield* FileSystem.FileSystem;
  const asset = yield* projectIconAsset({
    workspaceRoot: project.workspaceRoot,
    faviconPath: project.faviconPath ?? undefined,
  });
  if (asset === null || (asset.kind !== "file" && asset.kind !== "bytes")) return null;
  if (asset.kind === "file") {
    const { size } = yield* fileSystem.stat(asset.path);
    if (size > MAIL_ICON_MAX_BYTES) return null;
  }
  const bytes = asset.kind === "bytes" ? asset.bytes : yield* fileSystem.readFile(asset.path);
  const mimeType = iconTypeOf(bytes);
  if (mimeType === null) return null;
  const icon: MailProjectIcon = {
    kind: "image",
    mimeType,
    base64: Buffer.from(bytes).toString("base64"),
  };
  return icon;
});

const iconOf = (project: Project) =>
  project.projectIcon
    ? Effect.succeed(project.projectIcon)
    : imageOf(project).pipe(Effect.orElseSucceed(() => null));

export const mailSenderOf = Effect.fn("mailSenderOf")(function* (caller: MailCaller) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const { environmentId, label } = yield* environment.getDescriptor;
  const here = { environmentId, machine: label };
  if (caller.origin === "external") {
    return { ...here, origin: "external", client: caller.client } satisfies MailSender;
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const { threadId } = caller;
  const shell = yield* threads.getThreadShell(threadId);
  const project =
    shell === null ? null : Option.getOrNull(yield* projects.getById(shell.projectId));
  const icon = project === null ? null : yield* iconOf(project);
  return {
    ...here,
    origin: "internal",
    thread: { threadId, ...(shell === null ? {} : { title: shell.title }) },
    ...(shell === null ? {} : { model: shell.modelSelection.model }),
    ...(project === null
      ? {}
      : { project: { title: project.title, ...(icon === null ? {} : { icon }) } }),
  } satisfies MailSender;
});

export const resolveRootThread = Effect.fn("mailSender.resolveRootThread")(function* (
  threadId: ThreadId,
) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const environmentId = yield* environment.getEnvironmentId;
  const visited = new Set<ThreadId>();
  let currentId: ThreadId | null = threadId;
  let resolved: MailThreadRef = { environmentId, threadId };

  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const shell: Effect.Success<ReturnType<typeof threads.getThreadShell>> = yield* threads
      .getThreadShell(currentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt != null) break;
    resolved = { environmentId, threadId: shell.id, title: shell.title };
    currentId = nextMailboxParentThreadId(shell.lineage);
  }

  return resolved;
});

export const isThreadAncestor = Effect.fn("mailSender.isThreadAncestor")(function* (
  ancestorId: ThreadId,
  descendantId: ThreadId,
) {
  if (ancestorId === descendantId) return true;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const visited = new Set<ThreadId>();
  let currentId: ThreadId | null = descendantId;

  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const shell: Effect.Success<ReturnType<typeof threads.getThreadShell>> = yield* threads
      .getThreadShell(currentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt != null) break;
    const parentId = nextMailboxParentThreadId(shell.lineage);
    if (parentId === null) break;
    if (parentId === ancestorId) {
      const ancestorShell = yield* threads
        .getThreadShell(ancestorId)
        .pipe(Effect.orElseSucceed(() => null));
      return ancestorShell !== null && ancestorShell.deletedAt == null;
    }
    currentId = parentId;
  }

  return false;
});

export const withTheirTitles = Effect.fn("mailSender.withTheirTitles")(function* <
  Draft extends {
    readonly about?: ReadonlyArray<MailThreadRef>;
    readonly userAskedIn?: MailThreadRef;
  },
>(draft: Draft) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const here = yield* environment.getEnvironmentId;
  const titled = Effect.fnUntraced(function* ({ environmentId, threadId }: MailThreadRef) {
    const shell =
      environmentId === here
        ? yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))
        : null;
    return { environmentId, threadId, ...(shell === null ? {} : { title: shell.title }) };
  });
  const { about, userAskedIn } = draft;
  return {
    ...draft,
    ...(about === undefined ? {} : { about: yield* Effect.forEach(about, titled) }),
    ...(userAskedIn === undefined ? {} : { userAskedIn: yield* titled(userAskedIn) }),
  };
});
