import * as DateTime from "effect/DateTime";
import {
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type IsoDateTime,
  type MessageId,
  type PinnedRosterEntry,
  type RosterEntry,
  type RosterKey,
  type Sha256Hex,
  type SignatureVerdict,
  type SignedFileRef,
  type SignedMessageSubmission,
  type SignedRosterEntry,
  type Signer,
  type ThreadId,
} from "@t3tools/contracts";

import {
  armorSignature,
  buildRosterEntrySignedBytes,
  buildSignedBytes,
  compareRosterEntryOrder,
  extractSignatureBody,
  sha256Hex,
} from "./signedText.ts";

type OpenPgpModule = typeof import("openpgp");

let openPgpPromise: Promise<OpenPgpModule> | undefined;

function loadOpenPgp(): Promise<OpenPgpModule> {
  openPgpPromise ??= import("openpgp");
  return openPgpPromise;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const ISO_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const KEY_CACHE_LIMIT = 512;

export interface ParsedPublicKey {
  readonly fingerprint: string;
  readonly keyId: string;
  readonly signingKeyIds: ReadonlyArray<string>;
  readonly signingFingerprints: ReadonlyArray<string>;
  readonly emails: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly canSign: boolean;
  readonly armored: string;
}

export interface VerifyRosterEntryOptions {
  readonly nowMs?: number;
  readonly maxClockSkewMs?: number;
}

export interface ComputedRosterResult {
  readonly snapshot: IdentityRosterSnapshot;
  readonly accepted: ReadonlyArray<RosterEntry>;
  readonly rejected: ReadonlyArray<{ readonly entry: RosterEntry; readonly reason: string }>;
}

export interface ValidateRosterAdmissionResult {
  readonly added: ReadonlyArray<SignedRosterEntry>;
  readonly duplicates: number;
  readonly rejected: ReadonlyArray<{ readonly entry: SignedRosterEntry; readonly reason: string }>;
  readonly snapshot: IdentityRosterSnapshot;
}

export interface VerifyMessageSignatureOptions {
  readonly expectedTo?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  };
  readonly expectedMessageId?: MessageId;
  readonly files?: ReadonlyArray<SignedFileRef>;
  readonly hasContextExpectation?: boolean;
  readonly contextSha256?: Sha256Hex;
  readonly previousDate?: IsoDateTime;
  readonly sentAt?: IsoDateTime;
  readonly checkedAt?: IsoDateTime;
  readonly priorValidCheckedAt?: IsoDateTime;
}

export interface VerifyMessageSignatureResult {
  readonly signatureHash: Sha256Hex | null;
  readonly fingerprint: string;
  readonly checkedAt: IsoDateTime;
  readonly verdict: SignatureVerdict;
  readonly signerKey?: RosterKey;
  readonly checkedSigners: ReadonlyArray<Signer>;
  readonly uncheckedSigners: ReadonlyArray<Signer>;
  readonly keyRemovedLater: boolean;
}

interface CachedParsedKey {
  readonly parsed: ParsedPublicKey;
  readonly key: import("openpgp").Key;
}

const parsedKeyCache = new Map<string, CachedParsedKey>();

export function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/g, "").toUpperCase();
}

function bytesToUpperHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out.toUpperCase();
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function parseIsoNanoseconds(value: string): bigint | null {
  const match = ISO_DATE_PATTERN.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const tzSign = match[9];
  const tzHour = match[10] !== undefined ? Number(match[10]) : 0;
  const tzMin = match[11] !== undefined ? Number(match[11]) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMin > 59
  ) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const tzOffsetMs =
    (tzHour * 60 + tzMin) * 60_000 * (tzSign === "-" ? 1 : tzSign === "+" ? -1 : 0);
  const fracNs = BigInt(fracRaw.padEnd(9, "0"));
  return BigInt(utcMs + tzOffsetMs) * 1_000_000n + fracNs;
}

export function compareIsoInstants(left: string, right: string): number {
  const leftNs = parseIsoNanoseconds(left);
  const rightNs = parseIsoNanoseconds(right);
  if (leftNs === null || rightNs === null) {
    return left.localeCompare(right);
  }
  if (leftNs === rightNs) return 0;
  return leftNs < rightNs ? -1 : 1;
}

function isoToEpochMs(value: string): number | null {
  const ns = parseIsoNanoseconds(value);
  if (ns === null) return null;
  return Number(ns / 1_000_000n);
}

async function extractParsedKey(key: import("openpgp").Key): Promise<ParsedPublicKey | null> {
  if (key.isPrivate()) return null;
  const fingerprint = normalizeFingerprint(key.getFingerprint());
  const keyId = key.getKeyID().toHex().toUpperCase();
  const signingKeyIds = new Set<string>([keyId]);
  const signingFingerprints = new Set<string>([fingerprint]);
  for (const subkey of key.subkeys) {
    signingKeyIds.add(subkey.getKeyID().toHex().toUpperCase());
    signingFingerprints.add(normalizeFingerprint(subkey.getFingerprint()));
  }

  const emails: string[] = [];
  for (const user of key.users) {
    const email = user.userID?.email?.trim();
    if (email && !emails.includes(email)) {
      emails.push(email);
    }
  }

  const createdAt = key.getCreationTime().toISOString();
  let expiresAt: string | null = null;
  try {
    const rawExpiry = await key.getExpirationTime();
    if (rawExpiry instanceof Date && Number.isFinite(rawExpiry.getTime())) {
      expiresAt = rawExpiry.toISOString();
    }
  } catch {
    expiresAt = null;
  }

  let canSign = false;
  try {
    await key.getSigningKey(undefined, null);
    canSign = true;
  } catch {
    canSign = false;
  }

  return {
    fingerprint,
    keyId,
    signingKeyIds: [...signingKeyIds],
    signingFingerprints: [...signingFingerprints],
    emails,
    createdAt,
    expiresAt,
    canSign,
    armored: key.armor().trim(),
  };
}

async function readCachedPublicKey(armoredKey: string): Promise<CachedParsedKey | null> {
  const trimmed = armoredKey.trim();
  if (trimmed.length === 0) return null;
  const cached = parsedKeyCache.get(trimmed);
  if (cached !== undefined) return cached;
  try {
    const openpgp = await loadOpenPgp();
    const key = await openpgp.readKey({ armoredKey: trimmed });
    const parsed = await extractParsedKey(key);
    if (parsed === null) return null;
    const entry: CachedParsedKey = { parsed, key };
    if (parsedKeyCache.size >= KEY_CACHE_LIMIT) {
      const oldest = parsedKeyCache.keys().next().value;
      if (oldest !== undefined) parsedKeyCache.delete(oldest);
    }
    parsedKeyCache.set(trimmed, entry);
    return entry;
  } catch {
    return null;
  }
}

export async function inspectPublicKey(armoredKey: string): Promise<ParsedPublicKey | null> {
  const cached = await readCachedPublicKey(armoredKey);
  return cached?.parsed ?? null;
}

const PGP_PUBLIC_KEY_BLOCK_PATTERN =
  /-----BEGIN PGP PUBLIC KEY BLOCK-----[\s\S]*?-----END PGP PUBLIC KEY BLOCK-----/g;

export async function inspectPublicKeys(
  armoredKeys: string,
): Promise<ReadonlyArray<ParsedPublicKey>> {
  const trimmed = armoredKeys.trim();
  if (trimmed.length === 0) return [];
  const blocks = trimmed.match(PGP_PUBLIC_KEY_BLOCK_PATTERN) ?? [trimmed];
  const openpgp = await loadOpenPgp();
  const parsed: ParsedPublicKey[] = [];
  const seenFingerprints = new Set<string>();
  for (const block of blocks) {
    try {
      const keys = await openpgp.readKeys({ armoredKeys: block });
      for (const key of keys) {
        const info = await extractParsedKey(key);
        if (info !== null && !seenFingerprints.has(info.fingerprint)) {
          seenFingerprints.add(info.fingerprint);
          parsed.push(info);
        }
      }
    } catch {
      continue;
    }
  }
  return parsed;
}

function isPinnedEntry(entry: RosterEntry): entry is PinnedRosterEntry {
  return entry.pinned === true;
}

export function rosterEntryContentHash(entry: RosterEntry): Sha256Hex {
  const normalizedKey = entry.publicKey.replace(/\r\n/g, "\n").trim();
  const payload = JSON.stringify([
    entry.kind,
    entry.pinned === true ? "pin" : "signed",
    entry.person,
    entry.github,
    entry.role,
    normalizedKey,
    entry.createdAt,
    entry.signedBy === null ? null : normalizeFingerprint(entry.signedBy),
    entry.armored === null ? null : extractSignatureBodySafe(entry.armored),
  ]);
  return sha256Hex(payload);
}

function extractSignatureBodySafe(armored: string): string {
  try {
    return extractSignatureBody(armored);
  } catch {
    return armored.trim();
  }
}

export function rosterEntrySignatureHash(armored: string): Sha256Hex | null {
  try {
    return sha256Hex(extractSignatureBody(armored));
  } catch {
    return null;
  }
}

function compareRosterEntriesDeterministic(left: RosterEntry, right: RosterEntry): number {
  const order = compareRosterEntryOrder(left, right);
  if (order !== 0) return order;
  const leftPin = isPinnedEntry(left) ? 0 : 1;
  const rightPin = isPinnedEntry(right) ? 0 : 1;
  if (leftPin !== rightPin) return leftPin - rightPin;
  return rosterEntryContentHash(left).localeCompare(rosterEntryContentHash(right));
}

function extractIssuerFromSignaturePacket(packet: unknown): {
  readonly signatureType: number | undefined;
  readonly issuerFingerprint: string | undefined;
  readonly created: Date | undefined;
} {
  if (typeof packet !== "object" || packet === null) {
    return { signatureType: undefined, issuerFingerprint: undefined, created: undefined };
  }
  const record = packet as {
    readonly signatureType?: unknown;
    readonly issuerFingerprint?: unknown;
    readonly created?: unknown;
  };
  const signatureType = typeof record.signatureType === "number" ? record.signatureType : undefined;
  const issuerFingerprint =
    record.issuerFingerprint instanceof Uint8Array && record.issuerFingerprint.length > 0
      ? bytesToUpperHex(record.issuerFingerprint)
      : undefined;
  const created =
    record.created instanceof Date && Number.isFinite(record.created.getTime())
      ? record.created
      : undefined;
  return { signatureType, issuerFingerprint, created };
}

export async function verifyRosterEntrySignature(
  entry: SignedRosterEntry,
  signerPublicKey: string,
  options?: VerifyRosterEntryOptions,
): Promise<
  | { readonly ok: true; readonly signerFingerprint: string; readonly targetKey: ParsedPublicKey }
  | { readonly ok: false; readonly reason: string }
> {
  const maxSkewMs = options?.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  const entryDateMs = isoToEpochMs(entry.createdAt);
  if (entryDateMs === null) {
    return { ok: false, reason: "Invalid createdAt timestamp." };
  }
  if (options?.nowMs !== undefined && entryDateMs > options.nowMs + maxSkewMs) {
    return { ok: false, reason: "Roster entry date is in the future." };
  }

  let canonicalText: string;
  let normalizedArmor: string;
  try {
    canonicalText = utf8Decoder.decode(buildRosterEntrySignedBytes(entry));
    normalizedArmor = armorSignature(entry.armored);
  } catch {
    return { ok: false, reason: "Malformed roster entry or signature armor." };
  }

  const targetCached = await readCachedPublicKey(entry.publicKey);
  if (targetCached === null) {
    return { ok: false, reason: "Target public key is not a valid PGP public key." };
  }
  if (entry.kind === "key-add" && !targetCached.parsed.canSign) {
    return { ok: false, reason: "Target public key cannot sign." };
  }

  const signerCached = await readCachedPublicKey(signerPublicKey);
  if (signerCached === null) {
    return { ok: false, reason: "Signer public key is invalid." };
  }
  if (normalizeFingerprint(entry.signedBy) !== signerCached.parsed.fingerprint) {
    return { ok: false, reason: "signedBy does not match signer key fingerprint." };
  }

  const openpgp = await loadOpenPgp();
  let signature: import("openpgp").Signature;
  try {
    signature = await openpgp.readSignature({ armoredSignature: normalizedArmor });
  } catch {
    return { ok: false, reason: "Unreadable PGP signature." };
  }

  if (signature.packets.length !== 1) {
    return { ok: false, reason: "Roster entry must carry exactly one signature packet." };
  }
  const packetInfo = extractIssuerFromSignaturePacket(signature.packets[0]);
  if (packetInfo.signatureType !== openpgp.enums.signature.text) {
    return { ok: false, reason: "Roster entry signature must be a canonical text signature." };
  }
  if (packetInfo.created === undefined) {
    return { ok: false, reason: "Roster entry signature lacks creation timestamp." };
  }
  const packetCreatedMs = packetInfo.created.getTime();
  if (options?.nowMs !== undefined && packetCreatedMs > options.nowMs + maxSkewMs) {
    return { ok: false, reason: "Roster entry signature date is in the future." };
  }
  if (Math.abs(packetCreatedMs - entryDateMs) > maxSkewMs) {
    return {
      ok: false,
      reason: "Roster entry timestamp does not match signature creation time.",
    };
  }

  try {
    const message = await openpgp.createMessage({ text: canonicalText });
    const result = await openpgp.verify({
      message,
      signature,
      verificationKeys: signerCached.key,
      date: packetInfo.created,
    });
    const first = result.signatures[0];
    if (first === undefined) {
      return { ok: false, reason: "Missing verification result." };
    }
    const verified = await first.verified;
    if (!verified) {
      return { ok: false, reason: "Roster entry signature verification failed." };
    }
  } catch {
    return { ok: false, reason: "Roster entry signature verification failed." };
  }

  return {
    ok: true,
    signerFingerprint: signerCached.parsed.fingerprint,
    targetKey: targetCached.parsed,
  };
}

function buildRosterSnapshot(
  keysByFp: ReadonlyMap<string, RosterKey>,
  accepted: ReadonlyArray<RosterEntry>,
  pinnedCount: number,
): IdentityRosterSnapshot {
  const keys = [...keysByFp.values()].sort((left, right) => {
    const byPinned = compareIsoInstants(left.pinnedAt, right.pinnedAt);
    if (byPinned !== 0) return byPinned;
    return left.fingerprint.localeCompare(right.fingerprint);
  });
  let updatedAt: IsoDateTime | null = null;
  for (const entry of accepted) {
    if (updatedAt === null || compareIsoInstants(entry.createdAt, updatedAt) > 0) {
      updatedAt = entry.createdAt;
    }
  }
  return {
    keys,
    log: [...accepted],
    hasRecoveryBreak: pinnedCount > 1,
    updatedAt,
  };
}

interface RosterReplayState {
  readonly keysByFp: Map<string, RosterKey>;
  readonly accepted: RosterEntry[];
  readonly seenContentHashes: Set<string>;
  readonly seenSigHashes: Set<string>;
  pinnedCount: number;
}

function createEmptyReplayState(): RosterReplayState {
  return {
    keysByFp: new Map<string, RosterKey>(),
    accepted: [],
    seenContentHashes: new Set<string>(),
    seenSigHashes: new Set<string>(),
    pinnedCount: 0,
  };
}

type ApplyEntryOutcome =
  | { readonly status: "accepted" }
  | { readonly status: "duplicate" }
  | { readonly status: "rejected"; readonly reason: string };

async function applyRosterEntryToState(
  state: RosterReplayState,
  entry: RosterEntry,
  options?: VerifyRosterEntryOptions,
): Promise<ApplyEntryOutcome> {
  if (isoToEpochMs(entry.createdAt) === null) {
    return { status: "rejected", reason: "Invalid createdAt timestamp." };
  }

  const contentHash = rosterEntryContentHash(entry);
  if (state.seenContentHashes.has(contentHash)) {
    return { status: "duplicate" };
  }

  if (isPinnedEntry(entry)) {
    const parsed = await inspectPublicKey(entry.publicKey);
    if (parsed === null || !parsed.canSign) {
      return { status: "rejected", reason: "Pinned public key is invalid or cannot sign." };
    }
    state.seenContentHashes.add(contentHash);
    state.pinnedCount += 1;
    state.keysByFp.set(parsed.fingerprint, {
      fingerprint: parsed.fingerprint,
      person: entry.person,
      github: [...entry.github],
      role: entry.role,
      publicKey: entry.publicKey,
      pinnedAt: entry.createdAt,
      manuallyPinned: true,
    });
    state.accepted.push(entry);
    return { status: "accepted" };
  }

  const sigHash = rosterEntrySignatureHash(entry.armored);
  if (sigHash === null) {
    return { status: "rejected", reason: "Malformed signature armor." };
  }
  if (state.seenSigHashes.has(sigHash)) {
    return { status: "rejected", reason: "Replayed roster signature." };
  }

  const signerFp = normalizeFingerprint(entry.signedBy);
  const signer = state.keysByFp.get(signerFp);
  if (signer === undefined || signer.removedAt !== undefined) {
    return { status: "rejected", reason: "Signer key is not currently pinned in roster." };
  }
  if (signer.role !== "person") {
    return { status: "rejected", reason: "Only a person-role key may sign roster entries." };
  }
  if (compareIsoInstants(entry.createdAt, signer.pinnedAt) < 0) {
    return { status: "rejected", reason: "Entry is dated before signer key was pinned." };
  }

  const verified = await verifyRosterEntrySignature(entry, signer.publicKey, options);
  if (!verified.ok) {
    return { status: "rejected", reason: verified.reason };
  }

  const targetFp = verified.targetKey.fingerprint;
  const existingTarget = state.keysByFp.get(targetFp);

  if (entry.kind === "key-add") {
    if (
      existingTarget?.removedAt !== undefined &&
      compareIsoInstants(entry.createdAt, existingTarget.removedAt) <= 0
    ) {
      return {
        status: "rejected",
        reason: "Cannot re-add a removed key with an entry dated at or before its removal.",
      };
    }
    state.keysByFp.set(targetFp, {
      fingerprint: targetFp,
      person: entry.person,
      github: [...entry.github],
      role: entry.role,
      publicKey: entry.publicKey,
      pinnedAt: entry.createdAt,
      manuallyPinned: false,
      signedBy: signer.fingerprint,
    });
    state.seenContentHashes.add(contentHash);
    state.seenSigHashes.add(sigHash);
    state.accepted.push(entry);
    return { status: "accepted" };
  }

  if (existingTarget === undefined || existingTarget.removedAt !== undefined) {
    return { status: "rejected", reason: "Cannot remove a key that is not currently active." };
  }
  if (compareIsoInstants(entry.createdAt, existingTarget.pinnedAt) < 0) {
    return { status: "rejected", reason: "Removal entry is dated before target key was pinned." };
  }
  state.keysByFp.set(targetFp, {
    ...existingTarget,
    removedAt: entry.createdAt,
  });
  state.seenContentHashes.add(contentHash);
  state.seenSigHashes.add(sigHash);
  state.accepted.push(entry);
  return { status: "accepted" };
}

async function replayEntries(
  entries: ReadonlyArray<RosterEntry>,
  options?: VerifyRosterEntryOptions,
): Promise<{
  readonly state: RosterReplayState;
  readonly rejected: ReadonlyArray<{ readonly entry: RosterEntry; readonly reason: string }>;
}> {
  const validDated: RosterEntry[] = [];
  const rejected: Array<{ readonly entry: RosterEntry; readonly reason: string }> = [];
  for (const entry of entries) {
    if (isoToEpochMs(entry.createdAt) === null) {
      rejected.push({ entry, reason: "Invalid createdAt timestamp." });
      continue;
    }
    validDated.push(entry);
  }

  const sorted = [...validDated].sort(compareRosterEntriesDeterministic);
  const state = createEmptyReplayState();

  for (const entry of sorted) {
    const outcome = await applyRosterEntryToState(state, entry, options);
    if (outcome.status === "duplicate") {
      rejected.push({ entry, reason: "Duplicate roster entry." });
    } else if (outcome.status === "rejected") {
      rejected.push({ entry, reason: outcome.reason });
    }
  }

  return { state, rejected };
}

export async function computeRosterFromLog(
  entries: ReadonlyArray<RosterEntry>,
  options?: VerifyRosterEntryOptions,
): Promise<ComputedRosterResult> {
  const { state, rejected } = await replayEntries(entries, options);
  return {
    snapshot: buildRosterSnapshot(state.keysByFp, state.accepted, state.pinnedCount),
    accepted: state.accepted,
    rejected,
  };
}

export async function validateRosterAdmission(
  existingLog: ReadonlyArray<RosterEntry>,
  incoming: ReadonlyArray<SignedRosterEntry>,
  options?: VerifyRosterEntryOptions,
): Promise<ValidateRosterAdmissionResult> {
  const replayOptions: VerifyRosterEntryOptions | undefined =
    options?.maxClockSkewMs !== undefined ? { maxClockSkewMs: options.maxClockSkewMs } : undefined;
  const base = await replayEntries(existingLog, replayOptions);
  const baseAccepted = [...base.state.accepted];

  const validIncoming: SignedRosterEntry[] = [];
  const rejected: Array<{ readonly entry: SignedRosterEntry; readonly reason: string }> = [];
  let duplicates = 0;

  for (const entry of incoming) {
    if (isoToEpochMs(entry.createdAt) === null) {
      rejected.push({ entry, reason: "Invalid createdAt timestamp." });
      continue;
    }
    validIncoming.push(entry);
  }

  const sortedIncoming = [...validIncoming].sort(compareRosterEntriesDeterministic);
  const added: SignedRosterEntry[] = [];

  for (const entry of sortedIncoming) {
    const outcome = await applyRosterEntryToState(base.state, entry, options);
    if (outcome.status === "duplicate") {
      duplicates += 1;
    } else if (outcome.status === "rejected") {
      rejected.push({ entry, reason: outcome.reason });
    } else {
      added.push(entry);
    }
  }

  if (added.length === 0) {
    return {
      added,
      duplicates,
      rejected,
      snapshot: buildRosterSnapshot(
        base.state.keysByFp,
        base.state.accepted,
        base.state.pinnedCount,
      ),
    };
  }

  const final = await replayEntries([...baseAccepted, ...added], replayOptions);
  const survivingAdded: SignedRosterEntry[] = [];
  const rejectedReasons = new Map<string, string>();
  for (const item of final.rejected) {
    rejectedReasons.set(rosterEntryContentHash(item.entry), item.reason);
  }
  for (const entry of added) {
    const hash = rosterEntryContentHash(entry);
    if (final.state.seenContentHashes.has(hash)) {
      survivingAdded.push(entry);
    } else {
      rejected.push({
        entry,
        reason: rejectedReasons.get(hash) ?? "Entry invalidated by roster replay.",
      });
    }
  }

  return {
    added: survivingAdded,
    duplicates,
    rejected,
    snapshot: buildRosterSnapshot(
      final.state.keysByFp,
      final.state.accepted,
      final.state.pinnedCount,
    ),
  };
}

function filesMatch(
  signedFiles: ReadonlyArray<SignedFileRef>,
  expectedFiles: ReadonlyArray<SignedFileRef>,
): boolean {
  if (signedFiles.length !== expectedFiles.length) return false;
  const encode = (file: SignedFileRef) => `${file.sha256}\0${file.name}`;
  const left = signedFiles.map(encode).sort();
  const right = expectedFiles.map(encode).sort();
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export async function verifyMessageSignature(
  submission: SignedMessageSubmission,
  text: string,
  roster: IdentityRosterSnapshot,
  options?: VerifyMessageSignatureOptions,
): Promise<VerifyMessageSignatureResult> {
  const checkedAt = options?.checkedAt ?? DateTime.formatIso(DateTime.nowUnsafe());

  let canonicalText: string;
  let normalizedArmor: string;
  let signatureHash: Sha256Hex;
  try {
    canonicalText = utf8Decoder.decode(buildSignedBytes(submission.statement, text));
    const sigBody = extractSignatureBody(submission.armored);
    signatureHash = sha256Hex(sigBody);
    normalizedArmor = armorSignature(sigBody);
  } catch {
    return {
      signatureHash: null,
      fingerprint: "",
      checkedAt,
      verdict: { is: "bad", why: "unreadable" },
      checkedSigners: [],
      uncheckedSigners: [],
      keyRemovedLater: false,
    };
  }

  const openpgp = await loadOpenPgp();
  let signature: import("openpgp").Signature;
  try {
    signature = await openpgp.readSignature({ armoredSignature: normalizedArmor });
  } catch {
    return {
      signatureHash: null,
      fingerprint: "",
      checkedAt,
      verdict: { is: "bad", why: "unreadable" },
      checkedSigners: [],
      uncheckedSigners: [],
      keyRemovedLater: false,
    };
  }

  if (signature.packets.length !== 1) {
    return {
      signatureHash: null,
      fingerprint: "",
      checkedAt,
      verdict: { is: "bad", why: "unreadable" },
      checkedSigners: [],
      uncheckedSigners: [],
      keyRemovedLater: false,
    };
  }

  const packetInfo = extractIssuerFromSignaturePacket(signature.packets[0]);
  if (packetInfo.signatureType !== openpgp.enums.signature.text) {
    return {
      signatureHash: null,
      fingerprint: "",
      checkedAt,
      verdict: { is: "bad", why: "unreadable" },
      checkedSigners: [],
      uncheckedSigners: [],
      keyRemovedLater: false,
    };
  }

  const signingKeyIds = signature.getSigningKeyIDs().map((id) => id.toHex().toUpperCase());
  const extractedFingerprint = packetInfo.issuerFingerprint ?? signingKeyIds[0] ?? "";

  const candidates: Array<{ readonly rosterKey: RosterKey; readonly cached: CachedParsedKey }> = [];
  for (const rosterKey of roster.keys) {
    const cached = await readCachedPublicKey(rosterKey.publicKey);
    if (cached === null) continue;
    const fpMatch =
      packetInfo.issuerFingerprint !== undefined &&
      (cached.parsed.fingerprint === packetInfo.issuerFingerprint ||
        cached.parsed.signingFingerprints.includes(packetInfo.issuerFingerprint));
    const idMatch = signingKeyIds.some(
      (id) => cached.parsed.keyId === id || cached.parsed.signingKeyIds.includes(id),
    );
    if (fpMatch || idMatch) {
      candidates.push({ rosterKey, cached });
    }
  }

  if (candidates.length === 0) {
    return {
      signatureHash,
      fingerprint: extractedFingerprint,
      checkedAt,
      verdict: { is: "unknown_key" },
      checkedSigners: [],
      uncheckedSigners: [],
      keyRemovedLater: false,
    };
  }

  const verifyDate =
    packetInfo.created ??
    DateTime.toDateUtc(
      DateTime.makeUnsafe(
        isoToEpochMs(submission.statement.date) ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
      ),
    );
  const message = await openpgp.createMessage({ text: canonicalText });

  let matchedKey: RosterKey | undefined;
  for (const candidate of candidates) {
    try {
      const verified = await openpgp.verify({
        message,
        signature,
        verificationKeys: candidate.cached.key,
        date: verifyDate,
      });
      const first = verified.signatures[0];
      if (first !== undefined && (await first.verified)) {
        matchedKey = candidate.rosterKey;
        break;
      }
    } catch {
      continue;
    }
  }

  if (matchedKey === undefined) {
    const primaryCandidate = candidates[0]!.rosterKey;
    return {
      signatureHash,
      fingerprint: primaryCandidate.fingerprint,
      checkedAt,
      verdict: { is: "bad", why: "mismatch" },
      signerKey: primaryCandidate,
      checkedSigners: [],
      uncheckedSigners: [],
      keyRemovedLater: false,
    };
  }

  let keyRemovedLater = false;
  if (matchedKey.removedAt !== undefined) {
    const checkedBeforeRemoval =
      options?.priorValidCheckedAt !== undefined &&
      compareIsoInstants(options.priorValidCheckedAt, matchedKey.removedAt) < 0;
    if (!checkedBeforeRemoval) {
      return {
        signatureHash,
        fingerprint: matchedKey.fingerprint,
        checkedAt,
        verdict: { is: "bad", why: "key_removed" },
        signerKey: matchedKey,
        checkedSigners: [],
        uncheckedSigners: [],
        keyRemovedLater: false,
      };
    }
    keyRemovedLater = true;
  }

  const checkedSigners: Signer[] = [];
  const uncheckedSigners: Signer[] = [];
  const rosterGithubLower = new Set(matchedKey.github.map((login) => login.toLowerCase()));

  for (const signer of submission.statement.signers) {
    const colon = signer.indexOf(":");
    const authority = signer.slice(0, colon);
    const name = signer.slice(colon + 1);
    if (authority === "github") {
      if (!rosterGithubLower.has(name.toLowerCase())) {
        return {
          signatureHash,
          fingerprint: matchedKey.fingerprint,
          checkedAt,
          verdict: { is: "bad", why: "wrong_signer" },
          signerKey: matchedKey,
          checkedSigners,
          uncheckedSigners,
          keyRemovedLater,
        };
      }
      checkedSigners.push(signer);
    } else {
      uncheckedSigners.push(signer);
    }
  }

  if (options?.expectedTo !== undefined) {
    if (
      submission.statement.to.environmentId !== options.expectedTo.environmentId ||
      submission.statement.to.threadId !== options.expectedTo.threadId
    ) {
      return {
        signatureHash,
        fingerprint: matchedKey.fingerprint,
        checkedAt,
        verdict: { is: "bad", why: "wrong_address" },
        signerKey: matchedKey,
        checkedSigners,
        uncheckedSigners,
        keyRemovedLater,
      };
    }
  }

  if (
    options?.expectedMessageId !== undefined &&
    submission.statement.id !== options.expectedMessageId
  ) {
    return {
      signatureHash,
      fingerprint: matchedKey.fingerprint,
      checkedAt,
      verdict: { is: "bad", why: "wrong_address" },
      signerKey: matchedKey,
      checkedSigners,
      uncheckedSigners,
      keyRemovedLater,
    };
  }

  if (
    submission.statement.kind === "edit" &&
    options?.previousDate !== undefined &&
    compareIsoInstants(submission.statement.date, options.previousDate) <= 0
  ) {
    return {
      signatureHash,
      fingerprint: matchedKey.fingerprint,
      checkedAt,
      verdict: { is: "bad", why: "outdated_edit" },
      signerKey: matchedKey,
      checkedSigners,
      uncheckedSigners,
      keyRemovedLater,
    };
  }

  if (submission.statement.kind === "confirm" && options?.sentAt !== undefined) {
    if (
      submission.statement.sent === undefined ||
      compareIsoInstants(submission.statement.sent, options.sentAt) !== 0
    ) {
      return {
        signatureHash,
        fingerprint: matchedKey.fingerprint,
        checkedAt,
        verdict: { is: "bad", why: "mismatch" },
        signerKey: matchedKey,
        checkedSigners,
        uncheckedSigners,
        keyRemovedLater,
      };
    }
  }

  if (options?.files !== undefined && !filesMatch(submission.statement.files, options.files)) {
    return {
      signatureHash,
      fingerprint: matchedKey.fingerprint,
      checkedAt,
      verdict: { is: "bad", why: "file_changed" },
      signerKey: matchedKey,
      checkedSigners,
      uncheckedSigners,
      keyRemovedLater,
    };
  }

  if (
    (options?.hasContextExpectation === true || options?.contextSha256 !== undefined) &&
    submission.statement.contextSha256 !== options?.contextSha256
  ) {
    return {
      signatureHash,
      fingerprint: matchedKey.fingerprint,
      checkedAt,
      verdict: { is: "bad", why: "context_changed" },
      signerKey: matchedKey,
      checkedSigners,
      uncheckedSigners,
      keyRemovedLater,
    };
  }

  return {
    signatureHash,
    fingerprint: matchedKey.fingerprint,
    checkedAt,
    verdict: { is: "valid" },
    signerKey: matchedKey,
    checkedSigners,
    uncheckedSigners,
    keyRemovedLater,
  };
}
