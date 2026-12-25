import { type IdentityRosterSnapshot, type RosterKey, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { handlerGroup } from "../wsHandlers/handlerGroup.ts";
import * as GitHubKeys from "./GitHubKeys.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as SignatureCheck from "./SignatureCheck.ts";

type RosterMethod =
  | typeof WS_METHODS.identityGetRoster
  | typeof WS_METHODS.identitySubscribeRoster
  | typeof WS_METHODS.identityPinFirst
  | typeof WS_METHODS.identityAppendRosterEntry
  | typeof WS_METHODS.identitySyncRoster
  | typeof WS_METHODS.identityFetchGitHubKeys
  | typeof WS_METHODS.identityCheckGitHubKey;

export const recheckRosterTransition = Effect.fn("Identity.recheckRosterTransition")(function* (
  signatureCheck: SignatureCheck.SignatureCheck["Service"],
  before: IdentityRosterSnapshot,
  after: IdentityRosterSnapshot,
) {
  const prevKeys = new Map<string, RosterKey>();
  for (const key of before.keys) {
    prevKeys.set(key.fingerprint, key);
  }
  const nextKeys = new Map<string, RosterKey>();
  for (const key of after.keys) {
    nextKeys.set(key.fingerprint, key);
  }

  for (const [fp, nextKey] of nextKeys) {
    const prev = prevKeys.get(fp);
    if (nextKey.removedAt === undefined && (prev === undefined || prev.removedAt !== undefined)) {
      yield* signatureCheck.recheckUnknown(fp).pipe(Effect.ignoreCause({ log: true }));
    }
  }

  for (const [fp, prevKey] of prevKeys) {
    if (prevKey.removedAt === undefined) {
      const nextKey = nextKeys.get(fp);
      if (nextKey === undefined || nextKey.removedAt !== undefined) {
        if (signatureCheck.recheckRemoved !== undefined) {
          yield* signatureCheck.recheckRemoved(fp).pipe(Effect.ignoreCause({ log: true }));
        }
      }
    }
  }
});

export const rosterHandlers = Effect.gen(function* () {
  const roster = yield* IdentityRoster.IdentityRoster;
  const githubKeys = yield* GitHubKeys.GitHubKeys;
  const signatureCheck = yield* SignatureCheck.SignatureCheck;

  return handlerGroup<RosterMethod>()({
    [WS_METHODS.identityGetRoster]: () => roster.current,
    [WS_METHODS.identitySubscribeRoster]: () => roster.changes,
    [WS_METHODS.identityPinFirst]: Effect.fn("Identity.pinFirst")(function* (input) {
      const before = yield* roster.current;
      const after = yield* roster.pinFirst(input);
      yield* recheckRosterTransition(signatureCheck, before, after);
      return after;
    }),
    [WS_METHODS.identityAppendRosterEntry]: Effect.fn("Identity.appendRosterEntry")(
      function* (input) {
        const before = yield* roster.current;
        const after = yield* roster.append(input.entry);
        yield* recheckRosterTransition(signatureCheck, before, after);
        return after;
      },
    ),
    [WS_METHODS.identitySyncRoster]: Effect.fn("Identity.syncRoster")(function* (input) {
      const before = yield* roster.current;
      const result = yield* roster.sync(input.entries);
      if (result.added > 0) {
        yield* recheckRosterTransition(signatureCheck, before, result.roster);
      }
      return result;
    }),
    [WS_METHODS.identityFetchGitHubKeys]: (input) =>
      githubKeys
        .fetchForUser(input.username)
        .pipe(Effect.map((keys) => ({ username: input.username, keys }))),
    [WS_METHODS.identityCheckGitHubKey]: (input) => githubKeys.checkPublished(input),
  });
});
