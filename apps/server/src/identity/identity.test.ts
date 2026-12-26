import {
  EnvironmentId,
  MessageId,
  ThreadId,
  WS_METHODS,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as Identity from "./index.ts";

const ENV_1 = EnvironmentId.make("env-1");
const THREAD_1 = ThreadId.make("thread-1");
const MSG_1 = MessageId.make("msg-1");
const SAMPLE_STATEMENT: SignedStatement = {
  version: 1,
  signers: ["github:octocat" as Signer],
  to: { environmentId: ENV_1, threadId: THREAD_1 },
  id: MSG_1,
  date: "2026-12-25T19:32:15.747Z",
  kind: "message",
  files: [],
};

const testIdentityLayer = Identity.layer.pipe(
  Layer.provide(Sqlite.layerMemory),
  Layer.provide(FetchHttpClient.layer),
);

describe("identity empty wiring and seams (A2, A3, A8)", () => {
  it.effect(
    "answers empty collections with an empty roster, validates roster/GitHub inputs, and keeps unbuilt piece seams typed not_available",
    () =>
      Effect.gen(function* () {
        const handlers = yield* Identity.identityHandlers;

        const roster = yield* handlers[WS_METHODS.identityGetRoster]();
        expect(roster).toEqual({ keys: [], log: [], hasRecoveryBreak: false, updatedAt: null });

        const rosterStream = yield* Stream.runCollect(
          handlers[WS_METHODS.identitySubscribeRoster]().pipe(Stream.take(1)),
        );
        expect(rosterStream).toEqual([roster]);

        const overrides = yield* handlers[WS_METHODS.identityGetOverrides]({
          refs: [{ environmentId: ENV_1, threadId: THREAD_1, messageId: MSG_1 }],
        });
        expect(overrides).toEqual({ overrides: [] });

        const holders = yield* handlers[WS_METHODS.identityOverrideHolders]({
          ref: { environmentId: ENV_1, threadId: THREAD_1, messageId: MSG_1 },
        });
        expect(holders).toEqual({ holders: [] });

        const unsigned = yield* handlers[WS_METHODS.identityListUnsignedMessages]({});
        expect(unsigned).toEqual({ items: [], nextCursor: null });

        const pinError = yield* Effect.flip(
          handlers[WS_METHODS.identityPinFirst]({
            person: "Test",
            github: ["octocat"],
            publicKey:
              "-----BEGIN PGP PUBLIC KEY BLOCK-----\n...\n-----END PGP PUBLIC KEY BLOCK-----",
          }),
        );
        expect(pinError._tag).toBe("IdentityError");
        expect(pinError.code).toBe("invalid_input");

        const ghError = yield* Effect.flip(
          handlers[WS_METHODS.identityFetchGitHubKeys]({ username: "-bad-login-" }),
        );
        expect(ghError._tag).toBe("IdentityError");
        expect(ghError.code).toBe("invalid_input");

        const quoteError = yield* Effect.flip(
          handlers[WS_METHODS.identityResolveQuote]({ request: { messageId: MSG_1 } }),
        );
        expect(quoteError.code).toBe("not_available");

        const confirmError = yield* Effect.flip(
          handlers[WS_METHODS.identityConfirmMessage]({
            statement: SAMPLE_STATEMENT,
            armored: "-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----",
            text: "hello",
          }),
        );
        expect(confirmError.code).toBe("not_available");

        const notifyError = yield* Effect.flip(
          handlers[WS_METHODS.identityNotifyOverride]({
            ref: { environmentId: ENV_1, threadId: THREAD_1, messageId: MSG_1 },
            threadIds: [THREAD_1],
          }),
        );
        expect(notifyError.code).toBe("not_available");
      }).pipe(Effect.provide(testIdentityLayer)),
  );
});
