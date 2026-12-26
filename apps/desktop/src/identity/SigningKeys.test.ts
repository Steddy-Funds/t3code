import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type PinnedRosterEntry,
  type Sha256Hex,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import { verifyMessageSignature } from "@t3tools/shared/signatureVerify";
import { signedBlock } from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as OpenPgpDriver from "./OpenPgpDriver.ts";
import * as SigningKeys from "./SigningKeys.ts";
import * as TouchId from "./TouchId.ts";

const ENV_1 = EnvironmentId.make("1ff91b06-1d39-43de-b402-1b968418c1a0");
const THREAD_1 = ThreadId.make("57fab2db-a739-4747-9b34-a7d8eb01b0a1");
const MSG_1 = MessageId.make("b9ec25b7-4e20-4c95-b921-1f81c3df8f4c");
const PROJECT_1 = ProjectId.make("proj-1");

const SHA_1 = "a".repeat(64) as Sha256Hex;
const SHA_2 = "b".repeat(64) as Sha256Hex;

const makeFakeSafeStorage = (available = true) => {
  const prefix = Buffer.from("ENC::");
  return Layer.succeed(
    ElectronSafeStorage.ElectronSafeStorage,
    ElectronSafeStorage.ElectronSafeStorage.of({
      isEncryptionAvailable: Effect.succeed(available),
      selectedStorageBackend: Effect.succeedNone,
      encryptString: (plaintext) =>
        Effect.succeed(Buffer.concat([prefix, Buffer.from(plaintext).reverse()])),
      decryptString: (ciphertext) =>
        Effect.succeed(Buffer.from(ciphertext.subarray(prefix.length)).reverse().toString("utf8")),
    }),
  );
};

const makeTouchIdLayer = (options?: { readonly calls?: string[]; readonly denyMessage?: string }) =>
  Layer.succeed(
    TouchId.TouchId,
    TouchId.TouchId.of({
      authorize: (reason) => {
        options?.calls?.push(reason);
        if (options?.denyMessage !== undefined) {
          return Effect.fail(new TouchId.TouchIdDeniedError({ message: options.denyMessage }));
        }
        return Effect.void;
      },
    }),
  );

const makeDesktopEnvLayer = (input: {
  readonly stateDir: string;
  readonly path: Path.Path;
  readonly platform: string;
}) =>
  Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
    path: input.path,
    stateDir: input.stateDir,
    platform: input.platform,
    isDevelopment: false,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

function makeStatement(overrides: Partial<SignedStatement> = {}): SignedStatement {
  return {
    version: 1,
    signers: ["github:mira-example" as Signer],
    to: { environmentId: ENV_1, threadId: THREAD_1 },
    id: MSG_1,
    date: "2026-12-25T19:32:15.747Z",
    kind: "message",
    files: [],
    ...overrides,
  };
}

const runGpgCommand = Effect.fn("SigningKeysTest.runGpgCommand")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly gnupgHome: string;
  readonly stdinText?: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const encoder = new TextEncoder();
  const cmd = ChildProcess.make(input.command, [...input.args], {
    env: {
      GNUPGHOME: input.gnupgHome,
      LC_ALL: "C",
      PATH: "/usr/bin:/bin:/usr/local/bin",
    },
    stdin: input.stdinText !== undefined ? Stream.make(encoder.encode(input.stdinText)) : "ignore",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  );
});

describe("SigningKeys (A1, A2, A3, A7, A9)", () => {
  it.effect(
    "reports unsupported and stores nothing on non-macOS or unavailable safeStorage (A1)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cases = [
          { platform: "linux", safeStorageAvailable: true },
          { platform: "darwin", safeStorageAvailable: false },
        ] as const;

        for (const testCase of cases) {
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const layer = SigningKeys.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                makeDesktopEnvLayer({ stateDir, path, platform: testCase.platform }),
                makeFakeSafeStorage(testCase.safeStorageAvailable),
                makeTouchIdLayer(),
                OpenPgpDriver.layer,
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const signingKeys = yield* SigningKeys.SigningKeys;
            const state = yield* signingKeys.getKeysState;
            expect(state).toEqual({
              supported: false,
              keys: [],
              defaultFingerprint: null,
              projectKeyOverrides: {},
            });

            const created = yield* Effect.result(
              signingKeys.createKey({ person: "Mira", github: "mira-example" }),
            );
            assert.isTrue(Result.isFailure(created));
            if (Result.isFailure(created)) {
              expect(created.failure.code).toBe("not_available");
            }

            const signRes = yield* signingKeys.signMessage({
              statement: makeStatement(),
              text: "hello",
            });
            expect(signRes).toEqual({ is: "unavailable", why: "client" });
          }).pipe(Effect.provide(layer));

          const keysPath = path.join(stateDir, "signing-keys.json");
          const rosterPath = path.join(stateDir, "local-roster.json");
          assert.isFalse(yield* fs.exists(keysPath));
          assert.isFalse(yield* fs.exists(rosterPath));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "creates Ed25519 keys on demand, enforces one per GitHub account, encrypts private key, and prompts Touch ID only on key changes (A1, A3)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const touchIdCalls: string[] = [];

        const layer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer({ calls: touchIdCalls }),
              OpenPgpDriver.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const initial = yield* signingKeys.getKeysState;
          expect(initial).toEqual({
            supported: true,
            keys: [],
            defaultFingerprint: null,
            projectKeyOverrides: {},
          });
          expect(touchIdCalls).toEqual([]);

          const key1 = yield* signingKeys.createKey({
            person: "Mira",
            github: "mira-example",
          });
          expect(key1.isDefault).toBe(true);
          expect(key1.publicKey).toContain("-----BEGIN PGP PUBLIC KEY BLOCK-----");
          expect(JSON.stringify(key1)).not.toContain("PRIVATE KEY");
          expect(touchIdCalls).toHaveLength(1);

          const dup = yield* Effect.result(
            signingKeys.createKey({ person: "Mira", github: "MIRA-EXAMPLE" }),
          );
          assert.isTrue(Result.isFailure(dup));
          if (Result.isFailure(dup)) {
            expect(dup.failure.code).toBe("invalid_input");
          }

          const key2 = yield* signingKeys.createKey({
            person: "Mira",
            github: "mira-work",
          });
          expect(key2.isDefault).toBe(false);
          expect(touchIdCalls).toHaveLength(2);

          const afterOverride = yield* signingKeys.setProjectKey({
            projectId: PROJECT_1,
            fingerprint: key2.fingerprint,
          });
          const key2Info = afterOverride.keys.find((k) => k.fingerprint === key2.fingerprint);
          expect(key2Info?.projectIds).toEqual([PROJECT_1]);

          const afterDefault = yield* signingKeys.setDefaultKey(key2.fingerprint);
          expect(afterDefault.keys.find((k) => k.fingerprint === key2.fingerprint)?.isDefault).toBe(
            true,
          );
          expect(afterDefault.keys.find((k) => k.fingerprint === key1.fingerprint)?.isDefault).toBe(
            false,
          );

          const touchIdBeforeSend = touchIdCalls.length;
          const signed = yield* signingKeys.signMessage({
            statement: makeStatement({ signers: ["github:mira-work" as Signer] }),
            text: "ship it",
            projectId: PROJECT_1,
          });
          expect(signed.is).toBe("signed");
          expect(touchIdCalls.length).toBe(touchIdBeforeSend);

          const rosterCreatedAt = DateTime.formatIso(DateTime.nowUnsafe());
          const rosterSign = yield* signingKeys.signRosterEntry({
            kind: "key-add",
            person: "Mira",
            github: ["mira-example"],
            role: "person",
            publicKey: key1.publicKey,
            signingFingerprint: key2.fingerprint,
            createdAt: rosterCreatedAt,
          });
          assert(rosterSign.is === "signed");
          expect(touchIdCalls.length).toBe(touchIdBeforeSend + 1);

          const pinKey2: PinnedRosterEntry = {
            kind: "key-add",
            pinned: true,
            person: "Mira",
            github: ["mira-work"],
            role: "person",
            publicKey: key2.publicKey,
            signedBy: null,
            armored: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          };
          const syncedRoster = yield* signingKeys.syncLocalRoster([pinKey2, rosterSign.entry]);
          expect(syncedRoster.keys.map((k) => k.fingerprint).sort()).toEqual(
            [key1.fingerprint, key2.fingerprint].sort(),
          );

          expect(touchIdCalls.slice(touchIdBeforeSend)).toEqual([
            expect.stringContaining(`Mira (${key1.fingerprint.slice(-12)})`),
            expect.stringContaining(`Mira (${key2.fingerprint.slice(-12)})`),
          ]);
          const afterDelete = yield* signingKeys.deleteKey(key2.fingerprint);
          expect(touchIdCalls.length).toBe(touchIdBeforeSend + 3);
          expect(afterDelete.keys.map((k) => k.fingerprint)).toEqual([key1.fingerprint]);
          expect(afterDelete.keys[0]?.isDefault).toBe(true);
          expect(afterDelete.keys[0]?.projectIds).toEqual([]);
        }).pipe(Effect.provide(layer));

        const rawStore = yield* fs.readFileString(path.join(stateDir, "signing-keys.json"));
        expect(rawStore).not.toContain("PRIVATE KEY");
        expect(rawStore).not.toContain("BEGIN PGP PRIVATE");
        expect(rawStore).toContain("encryptedPrivateKey");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "cancels key changes cleanly when Touch ID is denied and sanitizes private key errors (A1, A3)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();

        const deniedLayer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer({ denyMessage: "User canceled Touch ID" }),
              OpenPgpDriver.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const created = yield* Effect.result(
            signingKeys.createKey({ person: "Mira", github: "mira-example" }),
          );
          assert.isTrue(Result.isFailure(created));
          if (Result.isFailure(created)) {
            expect(created.failure.code).toBe("permission_denied");
          }
          const state = yield* signingKeys.getKeysState;
          expect(state.keys).toEqual([]);
        }).pipe(Effect.provide(deniedLayer));

        const leakingDriver = Layer.succeed(
          OpenPgpDriver.OpenPgpDriver,
          OpenPgpDriver.OpenPgpDriver.of({
            generateKey: () =>
              Effect.succeed({
                fingerprint: "A".repeat(40),
                keyId: "A".repeat(16),
                publicKey:
                  "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub\n-----END PGP PUBLIC KEY BLOCK-----",
                privateKey:
                  "-----BEGIN PGP PRIVATE KEY BLOCK-----\nSUPER_SECRET\n-----END PGP PRIVATE KEY BLOCK-----",
              }),
            signCanonicalText: ({ privateKey }) =>
              Effect.fail(
                new OpenPgpDriver.OpenPgpDriverError({
                  message: `boom ${privateKey}`,
                }),
              ),
            verifyMessage: () =>
              Effect.fail(new OpenPgpDriver.OpenPgpDriverError({ message: "unused" })),
            replayRoster: () =>
              Effect.fail(new OpenPgpDriver.OpenPgpDriverError({ message: "unused" })),
          }),
        );

        const leakStateDir = yield* fs.makeTempDirectoryScoped();
        const leakLayer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir: leakStateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer(),
              leakingDriver,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          yield* signingKeys.createKey({ person: "Mira", github: "mira-example" });
          const result = yield* signingKeys.signMessage({
            statement: makeStatement(),
            text: "hello",
          });
          expect(result.is).toBe("failed");
          if (result.is === "failed") {
            expect(result.message).not.toContain("PRIVATE KEY");
            expect(result.message).not.toContain("SUPER_SECRET");
          }
        }).pipe(Effect.provide(leakLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends with the existing key while Touch ID is open for a new account", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const prompt = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const layer = SigningKeys.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
            makeFakeSafeStorage(true),
            OpenPgpDriver.layer,
            Layer.succeed(TouchId.TouchId, {
              authorize: (reason) =>
                reason.includes("other-account")
                  ? Deferred.succeed(prompt, undefined).pipe(Effect.andThen(Deferred.await(unlock)))
                  : Effect.void,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const keys = yield* SigningKeys.SigningKeys;
        yield* keys.createKey({ person: "Mira", github: "mira-example" });
        const pending = yield* keys
          .createKey({ person: "Other", github: "other-account" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(prompt);
        const message = yield* keys.signMessage({
          statement: makeStatement(),
          text: "while waiting",
        });
        expect(message.is).toBe("signed");
        yield* Deferred.succeed(unlock, undefined);
        yield* Fiber.join(pending);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "builds canonical text itself, refuses raw/invalid inputs, and separates message vs roster domains (A2)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const signedPayloads: string[] = [];

        const spyDriver = Layer.effect(
          OpenPgpDriver.OpenPgpDriver,
          Effect.gen(function* () {
            const real = yield* OpenPgpDriver.OpenPgpDriver;
            return OpenPgpDriver.OpenPgpDriver.of({
              ...real,
              signCanonicalText: (input) => {
                signedPayloads.push(input.text);
                return real.signCanonicalText(input);
              },
            });
          }),
        ).pipe(Layer.provide(OpenPgpDriver.layer));

        const layer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer(),
              spyDriver,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const key = yield* signingKeys.createKey({
            person: "Mira",
            github: "mira-example",
          });

          const wrongSigner = yield* signingKeys.signMessage({
            statement: makeStatement({ signers: ["github:someone-else" as Signer] }),
            text: "spoof attempt",
          });
          expect(wrongSigner.is).toBe("failed");
          expect(signedPayloads).toHaveLength(0);

          const badDate = yield* signingKeys.signMessage({
            statement: makeStatement({ date: "not-a-date" }),
            text: "bad date",
          });
          expect(badDate.is).toBe("failed");
          expect(signedPayloads).toHaveLength(0);

          const msgSign = yield* signingKeys.signMessage({
            statement: makeStatement(),
            text: "T3-Roster: 1 key-add\nfake roster header in body",
          });
          assert.strictEqual(msgSign.is, "signed");
          expect(signedPayloads[0]?.startsWith("T3-Signed: 1 message\r\n")).toBe(true);

          const rosterSign = yield* signingKeys.signRosterEntry({
            kind: "key-add",
            person: "Mira",
            github: ["mira-example"],
            role: "person",
            publicKey: key.publicKey,
          });
          assert(rosterSign.is === "signed");
          expect(signedPayloads[1]?.startsWith("T3-Roster: 1 key-add\r\n")).toBe(true);

          const pinnedEntry: PinnedRosterEntry = {
            kind: "key-add",
            pinned: true,
            person: "Mira",
            github: ["mira-example"],
            role: "person",
            publicKey: key.publicKey,
            signedBy: null,
            armored: null,
            createdAt: "2026-12-25T10:00:00.000Z",
          };
          const rosterSnapshot = yield* signingKeys.syncLocalRoster([pinnedEntry]);

          if (rosterSign.is === "signed") {
            const rosterAsMessage = yield* Effect.promise(() =>
              verifyMessageSignature(
                { statement: makeStatement(), armored: rosterSign.entry.armored },
                "T3-Roster: 1 key-add\nfake roster header in body",
                rosterSnapshot,
              ),
            );
            expect(rosterAsMessage.verdict).toEqual({ is: "bad", why: "mismatch" });
          }

          if (msgSign.is === "signed") {
            const msgAsRoster = yield* signingKeys.syncLocalRoster([
              pinnedEntry,
              {
                kind: "key-add",
                pinned: false,
                person: "Spoof",
                github: ["spoof"],
                role: "person",
                publicKey: key.publicKey,
                signedBy: key.fingerprint,
                armored: msgSign.armored,
                createdAt: "2026-12-25T20:00:00.000Z",
              },
            ]);
            expect(msgAsRoster.keys).toHaveLength(1);
            expect(msgAsRoster.keys[0]?.person).toBe("Mira");
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps Mac local-roster.json and checks messages solely against local roster (A7)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();

        const makeLayer = () =>
          SigningKeys.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
                makeFakeSafeStorage(true),
                makeTouchIdLayer(),
                OpenPgpDriver.layer,
              ),
            ),
          );

        const signedData = yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const key = yield* signingKeys.createKey({
            person: "Mira",
            github: "mira-example",
          });
          const statement = makeStatement();
          const signed = yield* signingKeys.signMessage({
            statement,
            text: "Approve release 42",
          });
          assert(signed.is === "signed");

          const beforePin = yield* signingKeys.checkMessage({
            statement,
            armored: signed.armored,
            text: "Approve release 42",
          });
          expect(beforePin.verdict).toEqual({ is: "unknown_key" });

          const pinned: PinnedRosterEntry = {
            kind: "key-add",
            pinned: true,
            person: "Mira",
            github: ["mira-example"],
            role: "person",
            publicKey: key.publicKey,
            signedBy: null,
            armored: null,
            createdAt: "2026-12-25T10:00:00.000Z",
          };
          yield* signingKeys.syncLocalRoster([pinned]);
          return { key, statement, armored: signed.armored };
        }).pipe(Effect.provide(makeLayer()));

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const persistedRoster = yield* signingKeys.getLocalRoster;
          expect(persistedRoster.keys).toHaveLength(1);
          expect(persistedRoster.keys[0]?.fingerprint).toBe(signedData.key.fingerprint);

          const validCheck = yield* signingKeys.checkMessage({
            statement: signedData.statement,
            armored: signedData.armored,
            text: "Approve release 42",
          });
          expect(validCheck.verdict).toEqual({ is: "valid" });
          expect(validCheck.signerName).toBe("Mira");
          expect(validCheck.signerGithub).toEqual(["mira-example"]);

          const tamperedCheck = yield* signingKeys.checkMessage({
            statement: signedData.statement,
            armored: signedData.armored,
            text: "Approve release 43",
          });
          expect(tamperedCheck.verdict).toEqual({ is: "bad", why: "mismatch" });
        }).pipe(Effect.provide(makeLayer()));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "passes real gpg --verify as PGP block and after <sig> round-trip for all Gate 1 vectors (A9)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const gnupgHome = yield* fs.makeTempDirectoryScoped();
        yield* fs.chmod(gnupgHome, 0o700);

        const gpgCheck = yield* runGpgCommand({
          command: "gpg",
          args: ["--version"],
          gnupgHome,
        });
        if (gpgCheck.exitCode !== 0) {
          return;
        }

        const layer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer(),
              OpenPgpDriver.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const key = yield* signingKeys.createKey({
            person: "Mira",
            github: "mira-example",
          });

          const imported = yield* runGpgCommand({
            command: "gpg",
            args: ["--batch", "--import"],
            gnupgHome,
            stdinText: key.publicKey,
          });
          expect(imported.exitCode, imported.stderr).toBe(0);

          const vectors = [
            {
              name: "leading dash, CRLF, emoji, trailing spaces",
              text: "- first item\r\n-- second flag   \nemoji 🚀👨‍👩‍👧‍👦\t \nend",
              files: [] as ReadonlyArray<{ readonly sha256: Sha256Hex; readonly name: string }>,
            },
            {
              name: "empty text with files",
              text: "",
              files: [{ sha256: SHA_1, name: "attachment.pdf" }],
            },
          ];

          for (const vector of vectors) {
            const statement = makeStatement({
              files: [...vector.files],
              contextSha256: SHA_2,
            });
            const signed = yield* signingKeys.signMessage({
              statement,
              text: vector.text,
            });
            assert(signed.is === "signed");

            const directPgp = signedBlock.render(
              { statement, text: vector.text, armored: signed.armored },
              "gpg",
            );
            const directVerify = yield* runGpgCommand({
              command: "gpg",
              args: ["--batch", "--verify"],
              gnupgHome,
              stdinText: directPgp,
            });
            expect(
              directVerify.exitCode,
              `direct gpg --verify failed (${vector.name}): ${directVerify.stderr}`,
            ).toBe(0);

            const sigBlockText = signedBlock.render(
              { statement, text: vector.text, armored: signed.armored },
              "sig",
            );
            const found = signedBlock.find(sigBlockText);
            expect(found).toHaveLength(1);
            const roundTripPgp = signedBlock.render(
              {
                statement: found[0]!.statement,
                text: found[0]!.words,
                armored: found[0]!.armored,
              },
              "gpg",
            );
            const roundTripVerify = yield* runGpgCommand({
              command: "gpg",
              args: ["--batch", "--verify"],
              gnupgHome,
              stdinText: roundTripPgp,
            });
            expect(
              roundTripVerify.exitCode,
              `<sig> round-trip gpg --verify failed (${vector.name}): ${roundTripVerify.stderr}`,
            ).toBe(0);
          }
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(
            runGpgCommand({
              command: "gpgconf",
              args: ["--homedir", gnupgHome, "--kill", "all"],
              gnupgHome,
            }).pipe(Effect.ignore),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed when safeStorage is unavailable on a Mac with stored keys while keeping local roster verification working (A6, A7)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();

        const setupLayer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer(),
              OpenPgpDriver.layer,
            ),
          ),
        );

        const created = yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const key = yield* signingKeys.createKey({ person: "Mira", github: "mira-example" });
          const statement = makeStatement();
          const signed = yield* signingKeys.signMessage({
            statement,
            text: "locked keychain check",
          });
          assert(signed.is === "signed");
          yield* signingKeys.syncLocalRoster([
            {
              kind: "key-add",
              pinned: true,
              person: "Mira",
              github: ["mira-example"],
              role: "person",
              publicKey: key.publicKey,
              signedBy: null,
              armored: null,
              createdAt: "2026-12-25T10:00:00.000Z",
            },
          ]);
          return { key, statement, armored: signed.armored };
        }).pipe(Effect.provide(setupLayer));

        const failingSafeStorage = Layer.succeed(
          ElectronSafeStorage.ElectronSafeStorage,
          ElectronSafeStorage.ElectronSafeStorage.of({
            isEncryptionAvailable: Effect.fail(new Error("Keychain locked") as never),
            selectedStorageBackend: Effect.succeedNone,
            encryptString: () => Effect.fail(new Error("Keychain locked") as never),
            decryptString: () => Effect.fail(new Error("Keychain locked") as never),
          }),
        );

        for (const storageLayer of [makeFakeSafeStorage(false), failingSafeStorage]) {
          const lockedLayer = SigningKeys.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
                storageLayer,
                makeTouchIdLayer(),
                OpenPgpDriver.layer,
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const signingKeys = yield* SigningKeys.SigningKeys;
            const stateResult = yield* Effect.result(signingKeys.getKeysState);
            assert.isTrue(Result.isFailure(stateResult));
            if (Result.isFailure(stateResult)) {
              expect(stateResult.failure.code).toBe("storage_error");
            }

            const signResult = yield* signingKeys.signMessage({
              statement: created.statement,
              text: "do not send unsigned",
            });
            expect(signResult.is).toBe("failed");

            const rosterSignResult = yield* signingKeys.signRosterEntry({
              kind: "key-add",
              person: "Mira",
              github: ["mira-example"],
              role: "person",
              publicKey: created.key.publicKey,
            });
            expect(rosterSignResult.is).toBe("failed");

            const checked = yield* signingKeys.checkMessage({
              statement: created.statement,
              armored: created.armored,
              text: "locked keychain check",
            });
            expect(checked.verdict).toEqual({ is: "valid" });
          }).pipe(Effect.provide(lockedLayer));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "replaces the only key under one Touch ID prompt, moves default and project overrides, drops old private key, and pins unpinned old key first (v6 Replace)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const touchIdCalls: string[] = [];

        const layer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer({ calls: touchIdCalls }),
              OpenPgpDriver.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const oldKey = yield* signingKeys.createKey({ person: "Mira", github: "mira-example" });
          yield* signingKeys.setProjectKey({
            projectId: PROJECT_1,
            fingerprint: oldKey.fingerprint,
          });
          touchIdCalls.length = 0;

          const missing = yield* Effect.result(signingKeys.replaceKey("F".repeat(40)));
          assert.isTrue(Result.isFailure(missing));
          if (Result.isFailure(missing)) {
            expect(missing.failure.code).toBe("not_found");
          }
          expect(touchIdCalls).toHaveLength(0);

          const replacedState = yield* signingKeys.replaceKey(oldKey.fingerprint);
          expect(touchIdCalls).toHaveLength(1);
          expect(replacedState.keys).toHaveLength(1);
          const newKey = replacedState.keys[0]!;
          expect(newKey.fingerprint).not.toBe(oldKey.fingerprint);
          expect(newKey.person).toBe("Mira");
          expect(newKey.github).toBe("mira-example");
          expect(newKey.isDefault).toBe(true);
          expect(newKey.replacementPending).toBeUndefined();
          expect(newKey.projectIds).toEqual([PROJECT_1]);
          expect(replacedState.defaultFingerprint).toBe(newKey.fingerprint);
          expect(replacedState.projectKeyOverrides[PROJECT_1]).toBe(newKey.fingerprint);

          const rawStore = yield* fs.readFileString(path.join(stateDir, "signing-keys.json"));
          expect(rawStore).not.toContain(oldKey.fingerprint);
          expect(rawStore).toContain(newKey.fingerprint);

          const roster = yield* signingKeys.getLocalRoster;
          const oldRoster = roster.keys.find((entry) => entry.fingerprint === oldKey.fingerprint);
          const newRoster = roster.keys.find((entry) => entry.fingerprint === newKey.fingerprint);
          expect(oldRoster?.removedAt).toBeDefined();
          expect(newRoster?.removedAt).toBeUndefined();

          const signedEntries = roster.log.filter((entry) => !entry.pinned);
          expect(signedEntries).toHaveLength(2);
          const addEntry = signedEntries.find((entry) => entry.kind === "key-add");
          const removeEntry = signedEntries.find((entry) => entry.kind === "key-remove");
          assert(addEntry !== undefined && removeEntry !== undefined);
          expect(Date.parse(removeEntry.createdAt)).toBeGreaterThan(Date.parse(addEntry.createdAt));
          expect(Date.parse(addEntry.createdAt)).toBeGreaterThanOrEqual(
            Date.parse(oldRoster!.pinnedAt),
          );

          const statement = makeStatement();
          const signed = yield* signingKeys.signMessage({
            statement,
            text: "signed after replace",
            projectId: PROJECT_1,
          });
          assert(signed.is === "signed");
          const checked = yield* signingKeys.checkMessage({
            statement,
            armored: signed.armored,
            text: "signed after replace",
          });
          expect(checked.verdict).toEqual({ is: "valid" });
          expect(checked.fingerprint).toBe(newKey.fingerprint);

          const firstNewPinnedMs = Date.parse(newRoster!.pinnedAt);
          const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(firstNewPinnedMs - 5_000);
          try {
            expect(DateTime.toEpochMillis(DateTime.nowUnsafe())).toBeLessThan(firstNewPinnedMs);
            const secondReplaced = yield* signingKeys.replaceKey(newKey.fingerprint);
            const thirdKey = secondReplaced.keys[0]!;
            expect(thirdKey.fingerprint).not.toBe(newKey.fingerprint);
            expect(secondReplaced.defaultFingerprint).toBe(thirdKey.fingerprint);
            expect(secondReplaced.projectKeyOverrides[PROJECT_1]).toBe(thirdKey.fingerprint);

            const secondRoster = yield* signingKeys.getLocalRoster;
            const secondNewRoster = secondRoster.keys.find(
              (entry) => entry.fingerprint === thirdKey.fingerprint,
            );
            const firstNewAfterSecond = secondRoster.keys.find(
              (entry) => entry.fingerprint === newKey.fingerprint,
            );
            expect(firstNewAfterSecond?.removedAt).toBeDefined();
            expect(secondNewRoster?.removedAt).toBeUndefined();
            expect(Date.parse(secondNewRoster!.pinnedAt)).toBeGreaterThan(firstNewPinnedMs);
            expect(Date.parse(firstNewAfterSecond!.removedAt!)).toBeGreaterThan(
              Date.parse(secondNewRoster!.pinnedAt),
            );
          } finally {
            dateNowSpy.mockRestore();
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "recovers cleanly after a stop following step 2: hides pending key, keeps old key signing, refuses duplicate create, reuses same replacement, and delete drops both (v6 Replace)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const touchIdCalls: string[] = [];
        const generatedFingerprints: string[] = [];
        let failReplayOnce = true;

        const realOpenPgp = yield* OpenPgpDriver.OpenPgpDriver.pipe(
          Effect.provide(OpenPgpDriver.layer),
        );
        const instrumentedOpenPgp = Layer.succeed(
          OpenPgpDriver.OpenPgpDriver,
          OpenPgpDriver.OpenPgpDriver.of({
            generateKey: (input) =>
              realOpenPgp.generateKey(input).pipe(
                Effect.tap((generated) =>
                  Effect.sync(() => {
                    generatedFingerprints.push(generated.fingerprint.toUpperCase());
                  }),
                ),
              ),
            signCanonicalText: realOpenPgp.signCanonicalText,
            replayRoster: (entries) => {
              if (failReplayOnce) {
                failReplayOnce = false;
                return Effect.fail(
                  new OpenPgpDriver.OpenPgpDriverError({ message: "simulated step 3 crash" }),
                );
              }
              return realOpenPgp.replayRoster(entries);
            },
            verifyMessage: realOpenPgp.verifyMessage,
          }),
        );

        const layer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer({ calls: touchIdCalls }),
              instrumentedOpenPgp,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const oldKey = yield* signingKeys.createKey({ person: "Mira", github: "mira-example" });
          yield* signingKeys.setProjectKey({
            projectId: PROJECT_1,
            fingerprint: oldKey.fingerprint,
          });
          touchIdCalls.length = 0;

          const firstAttempt = yield* Effect.result(signingKeys.replaceKey(oldKey.fingerprint));
          assert.isTrue(Result.isFailure(firstAttempt));
          expect(generatedFingerprints).toHaveLength(2);
          const pendingReplacementFp = generatedFingerprints[1]!;

          const pendingState = yield* signingKeys.getKeysState;
          expect(pendingState.keys).toHaveLength(1);
          expect(pendingState.keys[0]?.fingerprint).toBe(oldKey.fingerprint);
          expect(pendingState.keys[0]?.replacementPending).toBe(true);
          expect(pendingState.defaultFingerprint).toBe(oldKey.fingerprint);

          const duplicateCreate = yield* Effect.result(
            signingKeys.createKey({ person: "Mira", github: "MIRA-EXAMPLE" }),
          );
          assert.isTrue(Result.isFailure(duplicateCreate));
          if (Result.isFailure(duplicateCreate)) {
            expect(duplicateCreate.failure.code).toBe("invalid_input");
          }

          const statement = makeStatement();
          const signedWhilePending = yield* signingKeys.signMessage({
            statement,
            text: "old key still signs",
          });
          assert(signedWhilePending.is === "signed");

          const finished = yield* signingKeys.replaceKey(oldKey.fingerprint);
          expect(generatedFingerprints).toHaveLength(2);
          expect(finished.keys).toHaveLength(1);
          expect(finished.keys[0]?.fingerprint).toBe(pendingReplacementFp);
          expect(finished.keys[0]?.replacementPending).toBeUndefined();
          expect(finished.defaultFingerprint).toBe(pendingReplacementFp);
          expect(finished.projectKeyOverrides[PROJECT_1]).toBe(pendingReplacementFp);

          failReplayOnce = true;
          const failedSecondReplace = yield* Effect.result(
            signingKeys.replaceKey(pendingReplacementFp),
          );
          assert.isTrue(Result.isFailure(failedSecondReplace));
          expect(generatedFingerprints).toHaveLength(3);

          const afterDelete = yield* signingKeys.deleteKey(pendingReplacementFp);
          expect(afterDelete.keys).toEqual([]);
          const rawStoreAfterDelete = yield* fs.readFileString(
            path.join(stateDir, "signing-keys.json"),
          );
          expect(rawStoreAfterDelete).not.toContain(pendingReplacementFp);
          expect(rawStoreAfterDelete).not.toContain(generatedFingerprints[2]!);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "finishes step 4 automatically with no Touch ID on the next use after a stop following step 3 (v6 Replace)",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* realFs.makeTempDirectoryScoped();
        const keysPath = path.join(stateDir, "signing-keys.json");

        let keysWrites = 0;
        let failStep4WriteOnce = false;
        const faultyFs = Layer.succeed(FileSystem.FileSystem, {
          ...realFs,
          rename: (oldPath: string, newPath: string) => {
            if (newPath === keysPath) {
              keysWrites += 1;
              if (failStep4WriteOnce && keysWrites >= 4) {
                failStep4WriteOnce = false;
                return Effect.fail({
                  _tag: "SystemError",
                  message: "simulated step 4 crash",
                } as never);
              }
            }
            return realFs.rename(oldPath, newPath);
          },
        } as FileSystem.FileSystem);

        const makeLayer = (touchIdCalls: string[], useFaultyFs: boolean) =>
          SigningKeys.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
                makeFakeSafeStorage(true),
                makeTouchIdLayer({ calls: touchIdCalls }),
                OpenPgpDriver.layer,
                useFaultyFs ? faultyFs : Layer.succeed(FileSystem.FileSystem, realFs),
                Layer.succeed(Path.Path, path),
              ),
            ),
          );

        const initialTouchId: string[] = [];
        const setup = yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const oldKey = yield* signingKeys.createKey({ person: "Mira", github: "mira-example" });
          yield* signingKeys.setProjectKey({
            projectId: PROJECT_1,
            fingerprint: oldKey.fingerprint,
          });
          failStep4WriteOnce = true;
          const failed = yield* Effect.result(signingKeys.replaceKey(oldKey.fingerprint));
          assert.isTrue(Result.isFailure(failed));
          return { oldKey };
        }).pipe(Effect.provide(makeLayer(initialTouchId, true)));

        const storeBeforeRecovery = yield* realFs.readFileString(keysPath);
        expect(storeBeforeRecovery).toContain(setup.oldKey.fingerprint);
        expect(storeBeforeRecovery).toContain("replacedByFingerprint");

        const restartTouchId: string[] = [];
        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const statement = makeStatement();
          const signed = yield* signingKeys.signMessage({
            statement,
            text: "auto step 4 recovery on sign",
            projectId: PROJECT_1,
          });
          assert(signed.is === "signed");
          expect(restartTouchId).toHaveLength(0);

          const state = yield* signingKeys.getKeysState;
          expect(state.keys).toHaveLength(1);
          const newKey = state.keys[0]!;
          expect(newKey.fingerprint).not.toBe(setup.oldKey.fingerprint);
          expect(state.defaultFingerprint).toBe(newKey.fingerprint);
          expect(state.projectKeyOverrides[PROJECT_1]).toBe(newKey.fingerprint);
          expect(newKey.replacementPending).toBeUndefined();

          const checked = yield* signingKeys.checkMessage({
            statement,
            armored: signed.armored,
            text: "auto step 4 recovery on sign",
          });
          expect(checked.verdict).toEqual({ is: "valid" });
          expect(checked.fingerprint).toBe(newKey.fingerprint);

          const rawStoreAfterRecovery = yield* realFs.readFileString(keysPath);
          expect(rawStoreAfterRecovery).not.toContain(setup.oldKey.fingerprint);
        }).pipe(Effect.provide(makeLayer(restartTouchId, false)));

        const secondStep3TouchId: string[] = [];
        const secondSetup = yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const current = (yield* signingKeys.getKeysState).keys[0]!;
          keysWrites = 2;
          failStep4WriteOnce = true;
          const failed = yield* Effect.result(signingKeys.replaceKey(current.fingerprint));
          assert.isTrue(Result.isFailure(failed));
          return { oldKey: current };
        }).pipe(Effect.provide(makeLayer(secondStep3TouchId, true)));

        const retryReplaceTouchId: string[] = [];
        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const recovered = yield* signingKeys.replaceKey(secondSetup.oldKey.fingerprint);
          expect(retryReplaceTouchId).toHaveLength(0);
          expect(recovered.keys).toHaveLength(1);
          expect(recovered.keys[0]?.fingerprint).not.toBe(secondSetup.oldKey.fingerprint);
          expect(recovered.projectKeyOverrides[PROJECT_1]).toBe(recovered.keys[0]?.fingerprint);
        }).pipe(Effect.provide(makeLayer(retryReplaceTouchId, false)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Item 9: copied blocks and Mac check stay valid on raw text for inline chips, file quotes, and legacy upgraded text",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const layer = SigningKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeDesktopEnvLayer({ stateDir, path, platform: "darwin" }),
              makeFakeSafeStorage(true),
              makeTouchIdLayer(),
              OpenPgpDriver.layer,
            ),
          ),
        );

        const inlineChipText =
          "Check [Terminal 1 lines 1-3](t3-context://v1/terminal/term-1) before merging";
        const fileQuoteText =
          "Review [src/app.ts:1-2](t3-context://v1/review-comment/rc-1) and approve";
        const legacyRawText = [
          "Look at \uFFFC please",
          "",
          "<terminal_context>",
          "- Terminal 1 lines 509-510:",
          "  509 | error: boom",
          "</terminal_context>",
        ].join("\n");
        const upgradedLegacy = upgradeLegacyContextMessage(legacyRawText);
        expect(upgradedLegacy.text).not.toBe(legacyRawText);

        yield* Effect.gen(function* () {
          const signingKeys = yield* SigningKeys.SigningKeys;
          const key = yield* signingKeys.createKey({ person: "Mara Vance", github: "maravance" });
          const pinEntry: PinnedRosterEntry = {
            kind: "key-add",
            pinned: true,
            person: "Mara Vance",
            github: ["maravance"],
            role: "person",
            publicKey: key.publicKey,
            signedBy: null,
            armored: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          };
          const roster = yield* signingKeys.syncLocalRoster([pinEntry]);

          for (const rawText of [inlineChipText, fileQuoteText, legacyRawText]) {
            const statement = makeStatement({
              signers: ["github:maravance" as Signer],
            });
            const signed = yield* signingKeys.signMessage({ statement, text: rawText });
            assert(signed.is === "signed");

            const sigBlock = signedBlock.render(
              { statement, text: rawText, armored: signed.armored },
              "sig",
            );
            const gpgBlock = signedBlock.render(
              { statement, text: rawText, armored: signed.armored },
              "gpg",
            );
            const parsedSig = signedBlock.find(sigBlock);
            const parsedGpg = signedBlock.find(gpgBlock);
            expect(parsedSig).toHaveLength(1);
            expect(parsedGpg).toHaveLength(1);

            const sigVerify = yield* Effect.promise(() =>
              verifyMessageSignature(
                { statement: parsedSig[0]!.statement, armored: parsedSig[0]!.armored },
                parsedSig[0]!.words,
                roster,
              ),
            );
            expect(sigVerify.verdict).toEqual({ is: "valid" });

            const gpgVerify = yield* Effect.promise(() =>
              verifyMessageSignature(
                { statement: parsedGpg[0]!.statement, armored: parsedGpg[0]!.armored },
                parsedGpg[0]!.words,
                roster,
              ),
            );
            expect(gpgVerify.verdict).toEqual({ is: "valid" });

            const macCheck = yield* signingKeys.checkMessage({
              statement,
              armored: signed.armored,
              text: rawText,
            });
            expect(macCheck.verdict).toEqual({ is: "valid" });
            expect(macCheck.signerName).toBe("Mara Vance");

            if (rawText === legacyRawText) {
              const alteredCheck = yield* signingKeys.checkMessage({
                statement,
                armored: signed.armored,
                text: upgradedLegacy.text,
              });
              expect(alteredCheck.verdict).toEqual({ is: "bad", why: "mismatch" });
            }
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
