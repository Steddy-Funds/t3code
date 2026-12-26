import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { handlerGroup } from "../wsHandlers/handlerGroup.ts";
import * as GitHubKeys from "./GitHubKeys.ts";
import * as IdentityRoster from "./IdentityRoster.ts";

type RosterMethod =
  | typeof WS_METHODS.identityGetRoster
  | typeof WS_METHODS.identitySubscribeRoster
  | typeof WS_METHODS.identityPinFirst
  | typeof WS_METHODS.identityAppendRosterEntry
  | typeof WS_METHODS.identitySyncRoster
  | typeof WS_METHODS.identityFetchGitHubKeys
  | typeof WS_METHODS.identityCheckGitHubKey;

export const rosterHandlers = Effect.gen(function* () {
  const roster = yield* IdentityRoster.IdentityRoster;
  const githubKeys = yield* GitHubKeys.GitHubKeys;

  return handlerGroup<RosterMethod>()({
    [WS_METHODS.identityGetRoster]: () => roster.current,
    [WS_METHODS.identitySubscribeRoster]: () => roster.changes,
    [WS_METHODS.identityPinFirst]: (input) => roster.pinFirst(input),
    [WS_METHODS.identityAppendRosterEntry]: (input) => roster.append(input.entry),
    [WS_METHODS.identitySyncRoster]: (input) => roster.sync(input.entries),
    [WS_METHODS.identityFetchGitHubKeys]: (input) =>
      githubKeys
        .fetchForUser(input.username)
        .pipe(Effect.map((keys) => ({ username: input.username, keys }))),
    [WS_METHODS.identityCheckGitHubKey]: (input) => githubKeys.checkPublished(input),
  });
});
