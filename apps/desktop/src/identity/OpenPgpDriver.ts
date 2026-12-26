import type {
  IdentityRosterSnapshot,
  RosterEntry,
  SignatureVerdict,
  SignedStatement,
} from "@t3tools/contracts";
import {
  computeRosterFromLog,
  inspectPublicKey,
  verifyMessageSignature,
} from "@t3tools/shared/signatureVerify";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const loadOpenPgp = () => import("openpgp");

export class OpenPgpDriverError extends Schema.TaggedError<OpenPgpDriverError>()(
  "OpenPgpDriverError",
  {
    message: Schema.String,
  },
) {}

export interface GeneratedOpenPgpKey {
  readonly fingerprint: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface VerifiedOpenPgpMessage {
  readonly fingerprint: string;
  readonly verdict: SignatureVerdict;
  readonly signerName?: string;
  readonly signerGithub?: ReadonlyArray<string>;
  readonly keyRemovedLater?: boolean;
}

export class OpenPgpDriver extends Context.Service<
  OpenPgpDriver,
  {
    readonly generateKey: (input: {
      readonly person: string;
      readonly github: string;
    }) => Effect.Effect<GeneratedOpenPgpKey, OpenPgpDriverError>;
    readonly signCanonicalText: (input: {
      readonly privateKey: string;
      readonly text: string;
    }) => Effect.Effect<string, OpenPgpDriverError>;
    readonly verifyMessage: (input: {
      readonly statement: SignedStatement;
      readonly armored: string;
      readonly text: string;
      readonly roster: IdentityRosterSnapshot;
    }) => Effect.Effect<VerifiedOpenPgpMessage, OpenPgpDriverError>;
    readonly replayRoster: (
      entries: ReadonlyArray<RosterEntry>,
    ) => Effect.Effect<IdentityRosterSnapshot, OpenPgpDriverError>;
  }
>()("@t3tools/desktop/identity/OpenPgpDriver") {}

export const layer = Layer.succeed(
  OpenPgpDriver,
  OpenPgpDriver.of({
    generateKey: Effect.fn("OpenPgpDriver.generateKey")(function* (input) {
      return yield* Effect.tryPromise({
        try: async (): Promise<GeneratedOpenPgpKey> => {
          const openpgp = await loadOpenPgp();
          const generated = await openpgp.generateKey({
            type: "ecc",
            curve: "ed25519Legacy",
            subkeys: [],
            config: { v6Keys: false },
            userIDs: [
              {
                name: input.person,
                email: `${input.github}@users.noreply.github.com`,
              },
            ],
            format: "armored",
          });
          const parsed = await inspectPublicKey(generated.publicKey);
          if (parsed === null || !parsed.canSign) {
            throw new Error("Generated OpenPGP key could not be inspected.");
          }
          return {
            fingerprint: parsed.fingerprint,
            keyId: parsed.keyId,
            publicKey: parsed.armored,
            privateKey: generated.privateKey,
          };
        },
        catch: () => new OpenPgpDriverError({ message: "Failed to generate OpenPGP signing key." }),
      });
    }),
    signCanonicalText: Effect.fn("OpenPgpDriver.signCanonicalText")(function* (input) {
      return yield* Effect.tryPromise({
        try: async (): Promise<string> => {
          const openpgp = await loadOpenPgp();
          const signingKey = await openpgp.readPrivateKey({ armoredKey: input.privateKey });
          const message = await openpgp.createMessage({ text: input.text });
          const armored = await openpgp.sign({
            message,
            signingKeys: signingKey,
            detached: true,
            config: {
              preferredHashAlgorithm: openpgp.enums.hash.sha512,
            },
          });
          return armored;
        },
        catch: () => new OpenPgpDriverError({ message: "Failed to sign text with OpenPGP." }),
      });
    }),
    verifyMessage: Effect.fn("OpenPgpDriver.verifyMessage")(function* (input) {
      return yield* Effect.tryPromise({
        try: async (): Promise<VerifiedOpenPgpMessage> => {
          const result = await verifyMessageSignature(
            { statement: input.statement, armored: input.armored },
            input.text,
            input.roster,
          );
          return {
            fingerprint: result.fingerprint,
            verdict: result.verdict,
            ...(result.signerKey !== undefined ? { signerName: result.signerKey.person } : {}),
            ...(result.signerKey !== undefined ? { signerGithub: result.signerKey.github } : {}),
            keyRemovedLater: result.keyRemovedLater,
          };
        },
        catch: () => new OpenPgpDriverError({ message: "Failed to verify message signature." }),
      });
    }),
    replayRoster: Effect.fn("OpenPgpDriver.replayRoster")(function* (entries) {
      return yield* Effect.tryPromise({
        try: async (): Promise<IdentityRosterSnapshot> => {
          const result = await computeRosterFromLog(entries);
          return result.snapshot;
        },
        catch: () => new OpenPgpDriverError({ message: "Failed to replay local identity roster." }),
      });
    }),
  }),
);
