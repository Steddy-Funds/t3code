import {
  MAIL_ICON_MAX_BYTES,
  type MailProjectIcon,
  type MailSender,
  type MailThreadRef,
  type Project,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { projectIconAsset } from "../assets/AssetAccess.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { iconTypeOf } from "./mailIcon.ts";
import type { OutboxCaller } from "./MailOutbox.ts";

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

export const mailSenderOf = Effect.fn("mailSenderOf")(function* (caller: OutboxCaller) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const { environmentId, label } = yield* environment.getDescriptor;
  const here = { environmentId, machine: label };
  if (caller.origin === "external") {
    return { ...here, origin: "external", client: caller.client } satisfies MailSender;
  }
  if (caller.threadId === null) return { ...here, origin: "t3" } satisfies MailSender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const { origin, threadId } = caller;
  const shell = yield* threads.getThreadShell(threadId);
  const project =
    shell === null ? null : Option.getOrNull(yield* projects.getById(shell.projectId));
  const icon = project === null ? null : yield* iconOf(project);
  return {
    ...here,
    origin,
    thread: { threadId, ...(shell === null ? {} : { title: shell.title }) },
    ...(shell === null || origin === "t3" ? {} : { model: shell.modelSelection.model }),
    ...(project === null
      ? {}
      : { project: { title: project.title, ...(icon === null ? {} : { icon }) } }),
  } satisfies MailSender;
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
