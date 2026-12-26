import {
  DesktopSigningKeyInfo,
  DesktopSigningKeysState,
  SignResult,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type PinnedRosterEntry,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as OpenPgpDriver from "../../identity/OpenPgpDriver.ts";
import * as SigningKeys from "../../identity/SigningKeys.ts";
import * as TouchId from "../../identity/TouchId.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  identityCheckMessage,
  identityCreateKey,
  identityDeleteKey,
  identityGetKeysState,
  identityGetLocalRoster,
  identityReplaceKey,
  identitySetDefaultKey,
  identitySetProjectKey,
  identitySignMessage,
  identitySignRosterEntry,
  identitySyncLocalRoster,
} from "./identity.ts";

const decodeCreated = Schema.decodeUnknownEffect(DesktopSigningKeyInfo);
const decodeKeysState = Schema.decodeUnknownEffect(DesktopSigningKeysState);
const decodeSigned = Schema.decodeUnknownEffect(SignResult);
const ENV_1 = EnvironmentId.make("1ff91b06-1d39-43de-b402-1b968418c1a0");
const THREAD_1 = ThreadId.make("57fab2db-a739-4747-9b34-a7d8eb01b0a1");
const MSG_1 = MessageId.make("b9ec25b7-4e20-4c95-b921-1f81c3df8f4c");
const PROJECT_1 = ProjectId.make("proj-1");

function makeStatement(): SignedStatement {
  return {
    version: 1,
    signers: ["github:mira-example" as Signer],
    to: { environmentId: ENV_1, threadId: THREAD_1 },
    id: MSG_1,
    date: "2026-12-25T19:32:15.747Z",
    kind: "message",
    files: [],
  };
}

describe("identity IPC sender authorization and preload isolation (A2, A10)", () => {
  it.effect(
    "only accepts the main app window top frame on app origin and rejects guests, webviews, subframes, popouts, and foreign origins (A2)",
    () =>
      Effect.gen(function* () {
        const getKeysStateSpy = vi.fn();
        const signMessageSpy = vi.fn();
        const fakeSigningKeys = Layer.succeed(SigningKeys.SigningKeys, {
          getKeysState: Effect.sync(() => {
            getKeysStateSpy();
            return { supported: true, keys: [], defaultFingerprint: null, projectKeyOverrides: {} };
          }),
          signMessage: () =>
            Effect.sync(() => {
              signMessageSpy();
              return { is: "unavailable", why: "no_key" } as const;
            }),
        } as unknown as SigningKeys.SigningKeys["Service"]);

        const mainFrame = { url: "t3code://app/thread/123" };
        const foreignFrame = { url: "https://evil.example/app" };
        const fileFrame = { url: "file:///etc/passwd" };
        const blankFrame = { url: "about:blank" };
        const devSchemeFrame = { url: "t3code-dev://app/thread/123" };
        const subFrameWithAppUrl = { url: "t3code://app/subframe" };

        const makeEnvAndWindow = (isDevelopment: boolean, hasMain = true) =>
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              isDevelopment,
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeed(
                hasMain
                  ? Option.some({
                      webContents: {
                        id: 1,
                        mainFrame: isDevelopment ? devSchemeFrame : mainFrame,
                      },
                    })
                  : Option.none(),
              ),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            fakeSigningKeys,
          );

        const rejectedEvents: ReadonlyArray<DesktopIpc.DesktopIpcInvokeEvent | undefined> = [
          undefined,
          { sender: { id: 2 }, senderFrame: mainFrame },
          { sender: { id: 99 }, senderFrame: foreignFrame },
          { sender: { id: 1 }, senderFrame: subFrameWithAppUrl },
          { sender: { id: 1 }, senderFrame: foreignFrame },
          { sender: { id: 1 }, senderFrame: fileFrame },
          { sender: { id: 1 }, senderFrame: blankFrame },
          { sender: { id: 1 }, senderFrame: devSchemeFrame },
          { sender: { id: 1 }, senderFrame: null },
        ];

        for (const event of rejectedEvents) {
          const stateRes = yield* Effect.result(
            identityGetKeysState
              .handler(undefined, event)
              .pipe(Effect.provide(makeEnvAndWindow(false))),
          );
          assert.isTrue(Result.isFailure(stateRes));
          if (Result.isFailure(stateRes)) {
            expect(stateRes.failure).toBeInstanceOf(DesktopIpc.DesktopIpcUntrustedSenderError);
          }

          const signRes = yield* Effect.result(
            identitySignMessage
              .handler({ statement: makeStatement(), text: "hello" }, event)
              .pipe(Effect.provide(makeEnvAndWindow(false))),
          );
          assert.isTrue(Result.isFailure(signRes));
          if (Result.isFailure(signRes)) {
            expect(signRes.failure).toBeInstanceOf(DesktopIpc.DesktopIpcUntrustedSenderError);
          }

          const replaceRes = yield* Effect.result(
            identityReplaceKey
              .handler("A".repeat(40), event)
              .pipe(Effect.provide(makeEnvAndWindow(false))),
          );
          assert.isTrue(Result.isFailure(replaceRes));
          if (Result.isFailure(replaceRes)) {
            expect(replaceRes.failure).toBeInstanceOf(DesktopIpc.DesktopIpcUntrustedSenderError);
          }
        }

        const missingMainRes = yield* Effect.result(
          identityGetKeysState
            .handler(undefined, { sender: { id: 1 }, senderFrame: mainFrame })
            .pipe(Effect.provide(makeEnvAndWindow(false, false))),
        );
        assert.isTrue(Result.isFailure(missingMainRes));

        const prodEventInDev = yield* Effect.result(
          identityGetKeysState
            .handler(undefined, { sender: { id: 1 }, senderFrame: mainFrame })
            .pipe(Effect.provide(makeEnvAndWindow(true))),
        );
        assert.isTrue(Result.isFailure(prodEventInDev));

        for (const url of [
          foreignFrame.url,
          fileFrame.url,
          blankFrame.url,
          devSchemeFrame.url,
          "t3code://other/",
        ]) {
          mainFrame.url = url;
          const denied = yield* Effect.result(
            identityGetKeysState
              .handler(undefined, { sender: { id: 1 }, senderFrame: mainFrame })
              .pipe(Effect.provide(makeEnvAndWindow(false))),
          );
          assert(Result.isFailure(denied));
        }
        mainFrame.url = "t3code://app/";
        expect(getKeysStateSpy).not.toHaveBeenCalled();
        expect(signMessageSpy).not.toHaveBeenCalled();

        const prodOk = yield* identityGetKeysState
          .handler(undefined, { sender: { id: 1 }, senderFrame: mainFrame })
          .pipe(Effect.provide(makeEnvAndWindow(false)));
        expect(prodOk).toEqual({
          supported: true,
          keys: [],
          defaultFingerprint: null,
          projectKeyOverrides: {},
        });

        const prodSignOk = yield* identitySignMessage
          .handler(
            { statement: makeStatement(), text: "hello" },
            { sender: { id: 1 }, senderFrame: mainFrame },
          )
          .pipe(Effect.provide(makeEnvAndWindow(false)));
        expect(prodSignOk).toEqual({ is: "unavailable", why: "no_key" });

        const devOk = yield* identityGetKeysState
          .handler(undefined, { sender: { id: 1 }, senderFrame: devSchemeFrame })
          .pipe(Effect.provide(makeEnvAndWindow(true)));
        expect(devOk).toEqual({
          supported: true,
          keys: [],
          defaultFingerprint: null,
          projectKeyOverrides: {},
        });
      }),
  );

  it.effect(
    "never exposes private key material or raw-bytes signing across preload or any identity IPC response (A10)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const preloadPath = path.resolve(import.meta.dirname, "../../preload.ts");
        const preloadSource = yield* fs.readFileString(preloadPath);

        expect(preloadSource).toContain("identity:");
        expect(preloadSource).not.toMatch(/signBytes|exportPrivateKey|getPrivateKey|privateKey/i);
        for (const method of [
          "getKeysState",
          "createKey",
          "setDefaultKey",
          "setProjectKey",
          "deleteKey",
          "replaceKey",
          "signMessage",
          "signRosterEntry",
          "checkMessage",
          "syncLocalRoster",
          "getLocalRoster",
        ]) {
          expect(preloadSource).toContain(`${method}:`);
        }

        const stateDir = yield* fs.makeTempDirectoryScoped();
        const mainFrame = { url: "t3code://app/" };
        const trustedEvent: DesktopIpc.DesktopIpcInvokeEvent = {
          sender: { id: 1 },
          senderFrame: mainFrame,
        };

        const prefix = Buffer.from("ENC::");
        const capturedPrivateKeys: string[] = [];
        const safeStorageLayer = Layer.succeed(
          ElectronSafeStorage.ElectronSafeStorage,
          ElectronSafeStorage.ElectronSafeStorage.of({
            isEncryptionAvailable: Effect.succeed(true),
            selectedStorageBackend: Effect.succeedNone,
            encryptString: (plaintext) => {
              capturedPrivateKeys.push(plaintext);
              return Effect.succeed(
                Buffer.concat([prefix, Buffer.from(plaintext, "utf8").reverse()]),
              );
            },
            decryptString: (ciphertext) =>
              Effect.succeed(
                Buffer.from(ciphertext.subarray(prefix.length)).reverse().toString("utf8"),
              ),
          }),
        );

        const desktopEnvLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          path,
          stateDir,
          platform: "darwin",
          isDevelopment: false,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

        const windowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({
            webContents: { id: 1, mainFrame },
          }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]);

        const touchIdLayer = Layer.succeed(
          TouchId.TouchId,
          TouchId.TouchId.of({ authorize: () => Effect.void }),
        );

        const signingKeysLayer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(desktopEnvLayer, safeStorageLayer, touchIdLayer, OpenPgpDriver.layer),
          ),
        );

        const fullLayer = Layer.mergeAll(desktopEnvLayer, windowLayer, signingKeysLayer);

        const responses = yield* Effect.gen(function* () {
          const r1 = yield* identityGetKeysState.handler(undefined, trustedEvent);
          const created = yield* decodeCreated(
            yield* identityCreateKey.handler(
              { person: "Mira", github: "mira-example" },
              trustedEvent,
            ),
          );
          const r2 = yield* identitySetDefaultKey.handler(created.fingerprint, trustedEvent);
          const r3 = yield* identitySetProjectKey.handler(
            { projectId: PROJECT_1, fingerprint: created.fingerprint },
            trustedEvent,
          );
          const signedMsg = yield* decodeSigned(
            yield* identitySignMessage.handler(
              { statement: makeStatement(), text: "hello world" },
              trustedEvent,
            ),
          );
          const signedRoster = yield* identitySignRosterEntry.handler(
            {
              kind: "key-add",
              person: "Mira",
              github: ["mira-example"],
              role: "person",
              publicKey: created.publicKey,
            },
            trustedEvent,
          );
          const pinned: PinnedRosterEntry = {
            kind: "key-add",
            pinned: true,
            person: "Mira",
            github: ["mira-example"],
            role: "person",
            publicKey: created.publicKey,
            signedBy: null,
            armored: null,
            createdAt: "2026-12-25T10:00:00.000Z",
          };
          const synced = yield* identitySyncLocalRoster.handler([pinned], trustedEvent);
          const localRoster = yield* identityGetLocalRoster.handler(undefined, trustedEvent);
          const checked =
            signedMsg.is === "signed"
              ? yield* identityCheckMessage.handler(
                  {
                    statement: makeStatement(),
                    armored: signedMsg.armored,
                    text: "hello world",
                  },
                  trustedEvent,
                )
              : null;
          const replaced = yield* decodeKeysState(
            yield* identityReplaceKey.handler(created.fingerprint, trustedEvent),
          );
          const replacementFp = replaced.keys[0]!.fingerprint;
          const deleted = yield* identityDeleteKey.handler(replacementFp, trustedEvent);
          return [
            r1,
            created,
            r2,
            r3,
            signedMsg,
            signedRoster,
            synced,
            localRoster,
            checked,
            replaced,
            deleted,
          ];
        }).pipe(Effect.provide(fullLayer));

        expect(capturedPrivateKeys).toHaveLength(2);
        const privateKeyLines = capturedPrivateKeys
          .flatMap((key) => key.split("\n"))
          .map((line) => line.trim())
          .filter((line) => line.length >= 16 && !line.startsWith("-----"));
        expect(privateKeyLines.length).toBeGreaterThan(0);

        const serializedAll = JSON.stringify(responses);
        expect(serializedAll).not.toContain("PRIVATE KEY");
        expect(serializedAll).not.toContain("encryptedPrivateKey");
        for (const fragment of privateKeyLines) {
          expect(serializedAll).not.toContain(fragment);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
