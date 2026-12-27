import type { SignedStatement } from "@t3tools/contracts";
import type { MobileOpenPgpCrypto } from "@t3tools/mobile-openpgp";
import {
  armorSignature,
  buildRosterEntrySignedBytes,
  buildSignedBytes,
  type RosterEntrySignable,
} from "@t3tools/shared/signedText";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function unsupportedKeyOperation(): Promise<never> {
  const error = new Error("Native Ed25519 is unavailable.");
  error.name = "NotSupportedError";
  return Promise.reject(error);
}

export function makeMobileOpenPgpCrypto<Algorithm>(expo: {
  readonly CryptoDigestAlgorithm: Readonly<
    Record<"SHA1" | "SHA256" | "SHA384" | "SHA512", Algorithm>
  >;
  readonly getRandomValues: (array: Uint8Array) => Uint8Array;
  readonly digest: (algorithm: Algorithm, data: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;
}): MobileOpenPgpCrypto {
  const hashes = new Map([
    ["SHA-1", expo.CryptoDigestAlgorithm.SHA1],
    ["SHA-256", expo.CryptoDigestAlgorithm.SHA256],
    ["SHA-384", expo.CryptoDigestAlgorithm.SHA384],
    ["SHA-512", expo.CryptoDigestAlgorithm.SHA512],
  ]);
  return {
    getRandomValues(array) {
      expo.getRandomValues(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
      return array;
    },
    subtle: {
      async digest(algorithm, data) {
        const hash = hashes.get(typeof algorithm === "string" ? algorithm : algorithm.name);
        if (hash === undefined) throw new Error("Unsupported OpenPGP digest.");
        const bytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        return expo.digest(hash, bytes);
      },
      generateKey: unsupportedKeyOperation,
      importKey: unsupportedKeyOperation,
    },
  };
}

export interface MobilePublicKey {
  readonly fingerprint: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly createdAt: string;
  readonly canSign: boolean;
}

export interface MobileSigningSecret {
  readonly privateKey: string;
  readonly fingerprint: string;
  readonly github: string;
}

export interface GeneratedMobileSigningKey extends MobileSigningSecret {
  readonly keyId: string;
  readonly publicKey: string;
  readonly createdAt: string;
  readonly person: string;
}

export function makeMobileOpenPgp(crypto?: MobileOpenPgpCrypto) {
  let openPgp: Promise<typeof import("openpgp")> | undefined;
  function loadOpenPgp() {
    return (openPgp ??= import("@t3tools/mobile-openpgp")
      .then(async ({ createMobileOpenPgp }) =>
        createMobileOpenPgp(crypto ?? makeMobileOpenPgpCrypto(await import("expo-crypto"))),
      )
      .catch((error: unknown) => {
        openPgp = undefined;
        throw error;
      }));
  }

  async function inspectMobilePublicKey(armoredKey: string): Promise<MobilePublicKey | null> {
    if (!armoredKey.trim().startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----")) return null;
    const pgp = await loadOpenPgp();
    const key = await pgp.readKey({ armoredKey }).catch(() => null);
    if (!key || key.isPrivate()) return null;
    const signingKey = await key.getSigningKey(undefined, null).catch(() => null);
    return {
      fingerprint: key.getFingerprint().toUpperCase(),
      keyId: key.getKeyID().toHex().toUpperCase(),
      publicKey: key.armor().trim(),
      createdAt: key.getCreationTime().toISOString(),
      canSign: signingKey !== null,
    };
  }

  function githubEmail(github: string) {
    return `${github}@users.noreply.github.com`;
  }

  async function generateMobileSigningKey(input: {
    readonly person: string;
    readonly github: string;
  }): Promise<GeneratedMobileSigningKey> {
    const pgp = await loadOpenPgp();
    const person = input.person.trim();
    const github = input.github.trim();
    const generated = await pgp.generateKey({
      type: "ecc",
      curve: "ed25519Legacy",
      subkeys: [],
      config: { v6Keys: false },
      userIDs: [{ name: person, email: githubEmail(github) }],
      format: "armored",
    });
    const key = await inspectMobilePublicKey(generated.publicKey);
    if (!key?.canSign || key.fingerprint.length !== 40) {
      throw new Error("Could not verify the new OpenPGP signing key.");
    }
    return {
      person,
      github,
      fingerprint: key.fingerprint,
      keyId: key.keyId,
      publicKey: key.publicKey,
      createdAt: key.createdAt,
      privateKey: generated.privateKey,
    };
  }

  async function readSigningKey(input: MobileSigningSecret) {
    const pgp = await loadOpenPgp();
    const signingKey = await pgp.readPrivateKey({ armoredKey: input.privateKey });
    const { user } = await signingKey.getPrimaryUser();
    if (
      !signingKey.isDecrypted() ||
      !(signingKey.keyPacket instanceof pgp.SecretKeyPacket) ||
      signingKey.keyPacket.version !== 4 ||
      signingKey.keyPacket.algorithm !== pgp.enums.publicKey.eddsaLegacy ||
      signingKey.subkeys.length !== 0 ||
      signingKey.getFingerprint().toUpperCase() !== input.fingerprint ||
      user.userID?.email?.toLowerCase() !== githubEmail(input.github).toLowerCase()
    ) {
      throw new Error("The stored signing key does not match the selected identity.");
    }
    await signingKey.keyPacket.validate();
    return signingKey;
  }

  async function validateMobileSigningSecret(input: MobileSigningSecret) {
    const key = await readSigningKey(input);
    await key.getSigningKey();
  }

  async function signCanonicalText(input: MobileSigningSecret & { readonly text: string }) {
    const pgp = await loadOpenPgp();
    const signingKey = await readSigningKey(input);
    const message = await pgp.createMessage({ text: input.text });
    return armorSignature(
      await pgp.sign({
        message,
        signingKeys: signingKey,
        detached: true,
        config: { preferredHashAlgorithm: pgp.enums.hash.sha512 },
      }),
    );
  }

  function signStatement(
    input: MobileSigningSecret & { readonly statement: SignedStatement; readonly text: string },
  ) {
    return signCanonicalText({
      ...input,
      text: utf8.decode(buildSignedBytes(input.statement, input.text)),
    });
  }

  function signRosterEntryPayload(
    input: MobileSigningSecret & { readonly entry: RosterEntrySignable },
  ) {
    if (input.entry.signedBy !== input.fingerprint) {
      throw new Error("The roster signer does not match the selected key.");
    }
    return signCanonicalText({
      ...input,
      text: utf8.decode(buildRosterEntrySignedBytes(input.entry)),
    });
  }

  return {
    generateMobileSigningKey,
    validateMobileSigningSecret,
    inspectMobilePublicKey,
    signCanonicalText,
    signStatement,
    signRosterEntryPayload,
  };
}

export const {
  generateMobileSigningKey,
  validateMobileSigningSecret,
  inspectMobilePublicKey,
  signCanonicalText,
  signStatement,
  signRosterEntryPayload,
} = makeMobileOpenPgp();
