import type { RepositoryIdentity } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { pushProblem } from "../compute/workspace/Publish.ts";
import { GitVcsDriver, RepositoryHooks } from "../vcs/GitVcsDriver.ts";
import { ownPullRequestRepositories } from "./pullRequestSyncKey.ts";

export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

interface PullRequest {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}
interface Picture {
  readonly caption: string;
  readonly extension: string;
}

/** Why the pictures are not up, and whether the same call can work later or once a file is changed. */
export class PicturesNotPushedError extends Schema.TaggedError<PicturesNotPushedError>()(
  "PicturesNotPushedError",
  { detail: Schema.String, retry: Schema.Boolean, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** By the first bytes, whatever the name says. Null for anything but a PNG, JPEG or WebP. */
export const pictureExtension = (bytes: Uint8Array) =>
  EXTENSIONS[imageMimeTypeFromBytes(bytes) ?? ""] ?? null;

const branchOf = ({ number }: PullRequest) => `pr-images/${number}`;

const PLACE = String.raw`\{\{\s*image\s+(\d+)\s*\}\}`;
const PLACE_OR_IMAGE = new RegExp(String.raw`${PLACE}|!\[(?:\\.|[^\]\\])*\]\(([^\s)]+)\)`, "gi");

/** A body for when its pictures are not up: nobody should read `{{image 1}}`. */
export const withoutPlaces = (body: string) => body.replace(new RegExp(PLACE, "gi"), "");

/**
 * Puts each picture where the body has `{{image 1}}`, else where an earlier picture of that number
 * was, else at the end. Links to earlier pictures go, since the new set replaced their files.
 */
export function placePictures(
  body: string,
  pullRequest: PullRequest,
  pictures: ReadonlyArray<Picture>,
) {
  const { host, repository } = pullRequest;
  const folder = `https://${host}/${repository}/blob/${branchOf(pullRequest)}/`;
  const links = pictures.map(({ caption, extension }, index) => {
    const text = caption.replace(/\s+/g, " ").replace(/[\\[\]]/g, "\\$&");
    return `![${text}](${folder}${index + 1}.${extension}?raw=true)`;
  });
  const named = new Set(
    [...body.matchAll(new RegExp(PLACE, "gi"))].map(([, number]) => Number(number)),
  );
  const placed = new Set<number>();
  const put = (number: number) => {
    placed.add(number);
    return links[number - 1] ?? "";
  };
  const text = body.replace(PLACE_OR_IMAGE, (found, place?: string, url?: string) => {
    if (place !== undefined) return put(Number(place));
    if (!url?.toLowerCase().startsWith(folder.toLowerCase())) return found;
    const number = Number.parseInt(url.slice(folder.length), 10);
    return named.has(number) ? "" : put(number);
  });
  const rest = links.filter((_, index) => !placed.has(index + 1));
  return [...(text.trim() ? [text.trimEnd()] : []), ...rest].join("\n\n");
}

const T3 = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

/**
 * Replaces the pull request's branch of pictures, which has one commit and no history, with this
 * machine's login and without the project's own hooks.
 */
export const pushPictures = Effect.fn("PullRequestPictures.push")(
  function* (
    { execute }: Pick<GitVcsDriver["Service"], "execute">,
    input: {
      readonly cwd: string;
      readonly pullRequest: PullRequest;
      readonly identity: RepositoryIdentity | null | undefined;
      readonly files: ReadonlyArray<{ readonly extension: string; readonly bytes: Uint8Array }>;
    },
  ) {
    const { cwd, pullRequest, identity, files } = input;
    const git = (args: ReadonlyArray<string>, stdin?: string | Uint8Array) =>
      execute({
        operation: "PullRequestPictures.commit",
        cwd,
        args,
        env: T3,
        ...(stdin === undefined ? {} : { stdin }),
      }).pipe(Effect.map(({ stdout }) => stdout.trim()));

    const repository = `${pullRequest.host}/${pullRequest.repository}`.toLowerCase();
    const remotes = new Map<string, { fetch: string[]; push: string[] }>();
    for (const line of (yield* git(["remote", "-v"])).split("\n")) {
      const [, name, url, use] = /^(\S+)\t(.+) \((fetch|push)\)(?: \[.*\])?$/.exec(line) ?? [];
      if (!name || !url) continue;
      const urls = remotes.get(name) ?? { fetch: [], push: [] };
      urls[use === "push" ? "push" : "fetch"].push(url);
      remotes.set(name, urls);
    }
    // A push goes to every push address of a remote.
    const single = [...remotes].flatMap(([name, { fetch, push }]) =>
      push.length === 1 ? [{ name, fetch: fetch[0], push: push[0]! }] : [],
    );
    // An SSH alias hides the host from the URL. The project's identity has it looked up, but only for
    // the address a remote fetches from.
    const known = ownPullRequestRepositories(identity).find(
      ({ key }) => `${key.host}/${key.repository}`.toLowerCase() === repository,
    )?.locator.remoteName;
    const remote =
      single.find(({ push }) => normalizeGitRemoteUrl(push).toLowerCase() === repository) ??
      single.find(({ name, fetch, push }) => name === known && push === fetch);
    if (!remote)
      return yield* new PicturesNotPushedError({
        detail: `This project has no Git remote that pushes to ${pullRequest.repository} and nowhere else.`,
        retry: false,
      });

    const entries: string[] = [];
    for (const [index, { extension, bytes }] of files.entries()) {
      const blob = yield* git(["hash-object", "-w", "--stdin"], bytes);
      entries.push(`100644 blob ${blob}\t${index + 1}.${extension}\n`);
    }
    const tree = yield* git(["mktree"], entries.join(""));
    const commit = yield* git(["commit-tree", tree, "-m", "Pull request pictures"]);
    const { exitCode, stderr } = yield* execute({
      operation: "PullRequestPictures.push",
      cwd,
      args: [
        "push",
        "--force",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "--",
        remote.name,
        `${commit}:refs/heads/${branchOf(pullRequest)}`,
      ],
      env: { LANGUAGE: "C" },
      allowNonZeroExit: true,
      timeoutMs: 5 * 60_000,
      pushes: true,
    });
    if (exitCode === 0) return;
    const { kind, message } = pushProblem(stderr);
    return yield* new PicturesNotPushedError({ detail: message, retry: kind === "unreachable" });
  },
  Effect.catchTags({
    GitCommandError: (cause) =>
      Effect.fail(
        new PicturesNotPushedError({
          detail: "Git could not make or push the pictures' commit.",
          retry: true,
          cause,
        }),
      ),
  }),
  Effect.provideService(RepositoryHooks, { _tag: "none" }),
);
