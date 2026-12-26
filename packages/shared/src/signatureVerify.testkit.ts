import type { SignedRosterEntry } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as openpgp from "openpgp";
import { buildRosterEntrySignedBytes } from "./signedText.ts";
import { inspectPublicKey } from "./signatureVerify.ts";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface ThrowawayKey {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly fingerprint: string;
}

function utcDate(iso: string): Date {
  return DateTime.toDateUtc(DateTime.makeUnsafe(iso));
}

export async function generateThrowawayKey(
  name: string,
  email: string,
  dateIso: string,
): Promise<ThrowawayKey> {
  const { privateKey, publicKey } = await openpgp.generateKey({
    type: "ecc",
    curve: "ed25519Legacy",
    userIDs: [{ name, email }],
    date: utcDate(dateIso),
    format: "armored",
  });
  const parsed = await inspectPublicKey(publicKey);
  if (parsed === null) throw new Error("Failed to parse generated key");
  return { publicKey: publicKey.trim(), privateKey, fingerprint: parsed.fingerprint };
}

export async function signBytesWithOpenPgp(
  bytes: Uint8Array,
  privateKeyArmored: string,
  dateIso: string,
): Promise<string> {
  const priv = await openpgp.readPrivateKey({ armoredKey: privateKeyArmored });
  const message = await openpgp.createMessage({ text: utf8Decoder.decode(bytes) });
  return openpgp.sign({
    message,
    signingKeys: priv,
    detached: true,
    date: utcDate(dateIso),
    config: { preferredHashAlgorithm: openpgp.enums.hash.sha512 },
  });
}

export async function signRosterEntry(
  input: Omit<SignedRosterEntry, "armored" | "pinned">,
  signerPrivateKey: string,
  signDateIso: string = input.createdAt,
): Promise<SignedRosterEntry> {
  const bytes = buildRosterEntrySignedBytes(input);
  const armored = await signBytesWithOpenPgp(bytes, signerPrivateKey, signDateIso);
  return { ...input, pinned: false, armored: armored.trim() };
}
