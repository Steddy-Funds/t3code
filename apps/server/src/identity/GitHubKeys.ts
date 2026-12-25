import {
  type GitHubGpgKey,
  type GitHubKeyPublicationStatus,
  IdentityError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const notAvailable = (operation: string) =>
  Effect.fail(
    new IdentityError({
      code: "not_available",
      message: `GitHubKeys.${operation} is not available yet.`,
    }),
  );

export class GitHubKeys extends Context.Service<
  GitHubKeys,
  {
    readonly fetchForUser: (
      username: string,
    ) => Effect.Effect<ReadonlyArray<GitHubGpgKey>, IdentityError>;
    readonly checkPublished: (input: {
      readonly username: string;
      readonly fingerprint: string;
    }) => Effect.Effect<GitHubKeyPublicationStatus, IdentityError>;
  }
>()("t3/identity/GitHubKeys") {}

export const layer = Layer.succeed(GitHubKeys, {
  fetchForUser: Effect.fn("GitHubKeys.fetchForUser")(() => notAvailable("fetchForUser")),
  checkPublished: Effect.fn("GitHubKeys.checkPublished")(() => notAvailable("checkPublished")),
});
