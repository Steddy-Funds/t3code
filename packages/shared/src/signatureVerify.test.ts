// oxlint-disable effecttsgo/node-builtin-import -- Interop test runs stock gpg in a temporary GNUPGHOME.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  MessageId,
  ThreadId,
  messageStanding,
  type PinnedRosterEntry,
  type RosterEntry,
  type Sha256Hex,
  type SignedRosterEntry,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as openpgp from "openpgp";
import { describe, expect, it } from "vite-plus/test";

import { buildRosterEntrySignedBytes, buildSignedBytes, signedBlock } from "./signedText.ts";
import {
  computeRosterFromLog,
  inspectPublicKey,
  inspectPublicKeys,
  normalizeFingerprint,
  validateRosterAdmission,
  verifyMessageSignature,
} from "./signatureVerify.ts";

const ENV_1 = EnvironmentId.make("1ff91b06-1d39-43de-b402-1b968418c1a0");
const THREAD_1 = ThreadId.make("57fab2db-a739-4747-9b34-a7d8eb01b0a1");
const MSG_1 = MessageId.make("b9ec25b7-4e20-4c95-b921-1f81c3df8f4c");
const SHA_1 = "a".repeat(64) as Sha256Hex;
const SHA_2 = "b".repeat(64) as Sha256Hex;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface ThrowawayKey {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly fingerprint: string;
}

function utcDate(iso: string): Date {
  return DateTime.toDateUtc(DateTime.makeUnsafe(iso));
}

async function generateThrowawayKey(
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
  return { publicKey, privateKey, fingerprint: parsed.fingerprint };
}

async function signBytesWithOpenPgp(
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

async function signRosterEntry(
  input: Omit<SignedRosterEntry, "armored" | "pinned">,
  signerPrivateKey: string,
  signDateIso: string = input.createdAt,
): Promise<SignedRosterEntry> {
  const bytes = buildRosterEntrySignedBytes(input);
  const armored = await signBytesWithOpenPgp(bytes, signerPrivateKey, signDateIso);
  return { ...input, pinned: false, armored };
}

function makeStatement(overrides: Partial<SignedStatement> = {}): SignedStatement {
  return {
    version: 1,
    signers: ["github:alice" as Signer],
    to: { environmentId: ENV_1, threadId: THREAD_1 },
    id: MSG_1,
    date: "2026-12-25T19:32:15.747Z",
    kind: "message",
    files: [],
    ...overrides,
  };
}

function hasGpg(): boolean {
  const result = NodeChildProcess.spawnSync("gpg", ["--version"], { stdio: "ignore" });
  return result.status === 0;
}

function seededShuffle<T>(items: ReadonlyArray<T>, seed: number): T[] {
  const copy = [...items];
  let state = seed >>> 0;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

describe("signatureVerify public key inspection & roster computation", () => {
  it("inspects single and multiple public keys and rejects private keys", async () => {
    const key1 = await generateThrowawayKey("Alice", "alice@example.test", "2026-12-01T00:00:00Z");
    const key2 = await generateThrowawayKey("Bob", "bob@example.test", "2026-12-02T00:00:00Z");

    const parsed1 = await inspectPublicKey(key1.publicKey);
    expect(parsed1).not.toBeNull();
    expect(parsed1!.fingerprint).toBe(key1.fingerprint);
    expect(parsed1!.canSign).toBe(true);
    expect(parsed1!.emails).toEqual(["alice@example.test"]);

    expect(await inspectPublicKey(key1.privateKey)).toBeNull();
    expect(await inspectPublicKey("not a key")).toBeNull();

    const bundle = await inspectPublicKeys(`${key1.publicKey}\n\n${key2.publicKey}`);
    expect(bundle.map((item) => item.fingerprint)).toEqual([key1.fingerprint, key2.fingerprint]);
  });

  it("computes the exact same roster for any permutation of entries (seeded property test)", async () => {
    const keyA = await generateThrowawayKey("Alice", "alice@example.test", "2026-12-25T10:00:00Z");
    const keyB = await generateThrowawayKey("Bob", "bob@example.test", "2026-12-25T10:00:00Z");
    const keyC = await generateThrowawayKey("Carol", "carol@example.test", "2026-12-25T10:00:00Z");

    const pinA: PinnedRosterEntry = {
      kind: "key-add",
      pinned: true,
      person: "Alice",
      github: ["alice"],
      role: "person",
      publicKey: keyA.publicKey,
      signedBy: null,
      armored: null,
      createdAt: "2026-12-25T11:00:00.000Z",
    };
    const addB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:00:00.000Z",
      },
      keyA.privateKey,
    );
    const addC = await signRosterEntry(
      {
        kind: "key-add",
        person: "Carol",
        github: ["carol"],
        role: "person",
        publicKey: keyC.publicKey,
        signedBy: keyB.fingerprint,
        createdAt: "2026-12-25T13:00:00.000Z",
      },
      keyB.privateKey,
    );
    const removeA = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Alice",
        github: ["alice"],
        role: "person",
        publicKey: keyA.publicKey,
        signedBy: keyB.fingerprint,
        createdAt: "2026-12-25T14:00:00.000Z",
      },
      keyB.privateKey,
    );

    const entries: ReadonlyArray<RosterEntry> = [pinA, addB, addC, removeA];
    const baseline = await computeRosterFromLog(entries);
    expect(baseline.rejected).toHaveLength(0);
    expect(baseline.snapshot.keys).toHaveLength(3);
    expect(baseline.snapshot.keys.find((k) => k.fingerprint === keyA.fingerprint)?.removedAt).toBe(
      "2026-12-25T14:00:00.000Z",
    );

    for (let seed = 1; seed <= 25; seed += 1) {
      const permuted = seededShuffle(entries, seed);
      const computed = await computeRosterFromLog(permuted);
      expect(computed.snapshot).toEqual(baseline.snapshot);
    }
  });

  it("refuses removed keys trying to resurrect themselves or add another key dated before removal", async () => {
    const keyA = await generateThrowawayKey("Alice", "alice@example.test", "2026-12-25T10:00:00Z");
    const keyB = await generateThrowawayKey("Bob", "bob@example.test", "2026-12-25T10:00:00Z");
    const keyC = await generateThrowawayKey("Carol", "carol@example.test", "2026-12-25T10:00:00Z");

    const pinA: PinnedRosterEntry = {
      kind: "key-add",
      pinned: true,
      person: "Alice",
      github: ["alice"],
      role: "person",
      publicKey: keyA.publicKey,
      signedBy: null,
      armored: null,
      createdAt: "2026-12-25T11:00:00.000Z",
    };
    const addB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:00:00.000Z",
      },
      keyA.privateKey,
    );
    const removeA = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Alice",
        github: ["alice"],
        role: "person",
        publicKey: keyA.publicKey,
        signedBy: keyB.fingerprint,
        createdAt: "2026-12-25T14:00:00.000Z",
      },
      keyB.privateKey,
    );

    const backdatedAddCByRemovedA = await signRosterEntry(
      {
        kind: "key-add",
        person: "Carol",
        github: ["carol"],
        role: "person",
        publicKey: keyC.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T13:00:00.000Z",
      },
      keyA.privateKey,
    );
    const backdatedReaddAByB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Alice",
        github: ["alice"],
        role: "person",
        publicKey: keyA.publicKey,
        signedBy: keyB.fingerprint,
        createdAt: "2026-12-25T13:30:00.000Z",
      },
      keyB.privateKey,
    );

    const admission = await validateRosterAdmission(
      [pinA, addB, removeA],
      [backdatedAddCByRemovedA, backdatedReaddAByB],
      { nowMs: Date.parse("2026-12-25T15:00:00.000Z") },
    );
    expect(admission.added).toHaveLength(0);
    expect(admission.rejected).toHaveLength(2);
    expect(admission.snapshot.keys.find((k) => k.fingerprint === keyC.fingerprint)).toBeUndefined();
    expect(admission.snapshot.keys.find((k) => k.fingerprint === keyA.fingerprint)?.removedAt).toBe(
      "2026-12-25T14:00:00.000Z",
    );
  });

  it("accepts roster entries signed 1s and 60s after createdAt and refuses beyond skew or future nowMs", async () => {
    const keyA = await generateThrowawayKey("Alice", "alice@example.test", "2026-12-25T10:00:00Z");
    const keyB = await generateThrowawayKey("Bob", "bob@example.test", "2026-12-25T10:00:00Z");
    const keyC = await generateThrowawayKey("Carol", "carol@example.test", "2026-12-25T10:00:00Z");
    const keyD = await generateThrowawayKey("Dave", "dave@example.test", "2026-12-25T10:00:00Z");
    const keyE = await generateThrowawayKey("Eve", "eve@example.test", "2026-12-25T10:00:00Z");

    const pinA: PinnedRosterEntry = {
      kind: "key-add",
      pinned: true,
      person: "Alice",
      github: ["alice"],
      role: "person",
      publicKey: keyA.publicKey,
      signedBy: null,
      armored: null,
      createdAt: "2026-12-25T11:00:00.000Z",
    };

    const addB1sLater = await signRosterEntry(
      {
        kind: "key-add",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:00:00.700Z",
      },
      keyA.privateKey,
      "2026-12-25T12:00:01.700Z",
    );

    const addC60sLater = await signRosterEntry(
      {
        kind: "key-add",
        person: "Carol",
        github: ["carol"],
        role: "person",
        publicKey: keyC.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:02:00.700Z",
      },
      keyA.privateKey,
      "2026-12-25T12:03:00.700Z",
    );

    const addDBeyondSkew = await signRosterEntry(
      {
        kind: "key-add",
        person: "Dave",
        github: ["dave"],
        role: "person",
        publicKey: keyD.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:04:00.700Z",
      },
      keyA.privateKey,
      "2026-12-25T12:10:01.000Z",
    );

    const addEFuture = await signRosterEntry(
      {
        kind: "key-add",
        person: "Eve",
        github: ["eve"],
        role: "person",
        publicKey: keyE.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T13:00:00.000Z",
      },
      keyA.privateKey,
      "2026-12-25T13:00:01.000Z",
    );

    const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-25T12:05:00.000Z"));
    const admission = await validateRosterAdmission(
      [pinA],
      [addB1sLater, addC60sLater, addDBeyondSkew, addEFuture],
      { nowMs },
    );

    expect(admission.added).toHaveLength(2);
    expect(admission.rejected).toHaveLength(2);
    expect(admission.snapshot.keys.map((k) => k.fingerprint)).toEqual(
      expect.arrayContaining([keyA.fingerprint, keyB.fingerprint, keyC.fingerprint]),
    );
    expect(admission.snapshot.keys.find((k) => k.fingerprint === keyD.fingerprint)).toBeUndefined();
    expect(admission.snapshot.keys.find((k) => k.fingerprint === keyE.fingerprint)).toBeUndefined();
  });

  it("refuses agent and swarm role keys from signing key-add or key-remove entries", async () => {
    const keyPerson = await generateThrowawayKey(
      "Alice",
      "alice@example.test",
      "2026-12-25T10:00:00Z",
    );
    const keyAgent = await generateThrowawayKey("Bot", "bot@example.test", "2026-12-25T10:00:00Z");
    const keySwarm = await generateThrowawayKey(
      "Swarm",
      "swarm@example.test",
      "2026-12-25T10:00:00Z",
    );
    const keyTarget = await generateThrowawayKey(
      "Target",
      "target@example.test",
      "2026-12-25T10:00:00Z",
    );

    const baseLog: RosterEntry[] = [
      {
        kind: "key-add",
        pinned: true,
        person: "Alice",
        github: ["alice"],
        role: "person",
        publicKey: keyPerson.publicKey,
        signedBy: null,
        armored: null,
        createdAt: "2026-12-25T11:00:00.000Z",
      },
      {
        kind: "key-add",
        pinned: true,
        person: "Bot",
        github: ["bot-gh"],
        role: "agent",
        publicKey: keyAgent.publicKey,
        signedBy: null,
        armored: null,
        createdAt: "2026-12-25T11:01:00.000Z",
      },
      {
        kind: "key-add",
        pinned: true,
        person: "Swarm",
        github: ["swarm-gh"],
        role: "swarm",
        publicKey: keySwarm.publicKey,
        signedBy: null,
        armored: null,
        createdAt: "2026-12-25T11:02:00.000Z",
      },
    ];

    const agentAddPerson = await signRosterEntry(
      {
        kind: "key-add",
        person: "Target",
        github: ["target"],
        role: "person",
        publicKey: keyTarget.publicKey,
        signedBy: keyAgent.fingerprint,
        createdAt: "2026-12-25T12:00:00.000Z",
      },
      keyAgent.privateKey,
    );
    const agentRemovePerson = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Alice",
        github: ["alice"],
        role: "person",
        publicKey: keyPerson.publicKey,
        signedBy: keyAgent.fingerprint,
        createdAt: "2026-12-25T12:01:00.000Z",
      },
      keyAgent.privateKey,
    );
    const swarmAddPerson = await signRosterEntry(
      {
        kind: "key-add",
        person: "Target",
        github: ["target"],
        role: "person",
        publicKey: keyTarget.publicKey,
        signedBy: keySwarm.fingerprint,
        createdAt: "2026-12-25T12:02:00.000Z",
      },
      keySwarm.privateKey,
    );
    const swarmRemovePerson = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Alice",
        github: ["alice"],
        role: "person",
        publicKey: keyPerson.publicKey,
        signedBy: keySwarm.fingerprint,
        createdAt: "2026-12-25T12:03:00.000Z",
      },
      keySwarm.privateKey,
    );

    const attempted = [agentAddPerson, agentRemovePerson, swarmAddPerson, swarmRemovePerson];
    const admission = await validateRosterAdmission(baseLog, attempted);
    expect(admission.added).toHaveLength(0);
    expect(admission.rejected).toHaveLength(4);
    expect(
      admission.snapshot.keys.find((k) => k.fingerprint === keyTarget.fingerprint),
    ).toBeUndefined();
    expect(
      admission.snapshot.keys.find((k) => k.fingerprint === keyPerson.fingerprint)?.removedAt,
    ).toBeUndefined();

    const fullReplay = await computeRosterFromLog([...baseLog, ...attempted]);
    expect(fullReplay.rejected).toHaveLength(4);
    expect(fullReplay.snapshot).toEqual(admission.snapshot);
  });

  it("produces the same roster for [remove B, re-add B, C added by B] sent whole or entry by entry", async () => {
    const keyA = await generateThrowawayKey("Alice", "alice@example.test", "2026-12-25T10:00:00Z");
    const keyB = await generateThrowawayKey("Bob", "bob@example.test", "2026-12-25T10:00:00Z");
    const keyC = await generateThrowawayKey("Carol", "carol@example.test", "2026-12-25T10:00:00Z");

    const pinA: PinnedRosterEntry = {
      kind: "key-add",
      pinned: true,
      person: "Alice",
      github: ["alice"],
      role: "person",
      publicKey: keyA.publicKey,
      signedBy: null,
      armored: null,
      createdAt: "2026-12-25T11:00:00.000Z",
    };
    const addB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:00:00.000Z",
      },
      keyA.privateKey,
    );
    const removeB = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T13:00:00.000Z",
      },
      keyA.privateKey,
    );
    const reAddB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T14:00:00.000Z",
      },
      keyA.privateKey,
    );
    const addCByB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Carol",
        github: ["carol"],
        role: "person",
        publicKey: keyC.publicKey,
        signedBy: keyB.fingerprint,
        createdAt: "2026-12-25T15:00:00.000Z",
      },
      keyB.privateKey,
    );

    const wholeBatch = await validateRosterAdmission([pinA], [addB, removeB, reAddB, addCByB]);
    expect(wholeBatch.added).toHaveLength(4);
    expect(wholeBatch.rejected).toHaveLength(0);
    expect(wholeBatch.snapshot.keys.find((k) => k.fingerprint === keyC.fingerprint)).toBeDefined();
    expect(
      wholeBatch.snapshot.keys.find((k) => k.fingerprint === keyB.fingerprint)?.removedAt,
    ).toBeUndefined();

    const incrementalLog: RosterEntry[] = [pinA];
    let incrementalSnapshot = (await computeRosterFromLog(incrementalLog)).snapshot;
    for (const entry of [addB, removeB, reAddB, addCByB]) {
      const step = await validateRosterAdmission(incrementalLog, [entry]);
      expect(step.added).toHaveLength(1);
      expect(step.rejected).toHaveLength(0);
      incrementalLog.push(...step.added);
      incrementalSnapshot = step.snapshot;
    }

    expect(incrementalSnapshot).toEqual(wholeBatch.snapshot);
  });

  it("drops C on replay when a late removal of B is dated before B added C, and respects arrival order for post-removal late entries", async () => {
    const keyA = await generateThrowawayKey("Alice", "alice@example.test", "2026-12-25T10:00:00Z");
    const keyB = await generateThrowawayKey("Bob", "bob@example.test", "2026-12-25T10:00:00Z");
    const keyC = await generateThrowawayKey("Carol", "carol@example.test", "2026-12-25T10:00:00Z");

    const pinA: PinnedRosterEntry = {
      kind: "key-add",
      pinned: true,
      person: "Alice",
      github: ["alice"],
      role: "person",
      publicKey: keyA.publicKey,
      signedBy: null,
      armored: null,
      createdAt: "2026-12-25T11:00:00.000Z",
    };
    const addB = await signRosterEntry(
      {
        kind: "key-add",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:00:00.000Z",
      },
      keyA.privateKey,
    );
    const addCAt13 = await signRosterEntry(
      {
        kind: "key-add",
        person: "Carol",
        github: ["carol"],
        role: "person",
        publicKey: keyC.publicKey,
        signedBy: keyB.fingerprint,
        createdAt: "2026-12-25T13:00:00.000Z",
      },
      keyB.privateKey,
    );
    const removeBAt1230 = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T12:30:00.000Z",
      },
      keyA.privateKey,
    );
    const removeBAt14 = await signRosterEntry(
      {
        kind: "key-remove",
        person: "Bob",
        github: ["bob"],
        role: "person",
        publicKey: keyB.publicKey,
        signedBy: keyA.fingerprint,
        createdAt: "2026-12-25T14:00:00.000Z",
      },
      keyA.privateKey,
    );

    const lateEarlierRemoval = await validateRosterAdmission(
      [pinA, addB, addCAt13],
      [removeBAt1230],
    );
    expect(lateEarlierRemoval.added).toHaveLength(1);
    expect(
      lateEarlierRemoval.snapshot.keys.find((k) => k.fingerprint === keyC.fingerprint),
    ).toBeUndefined();
    expect(
      lateEarlierRemoval.snapshot.keys.find((k) => k.fingerprint === keyB.fingerprint)?.removedAt,
    ).toBe("2026-12-25T12:30:00.000Z");

    const removalFirst = await validateRosterAdmission([pinA, addB, removeBAt14], [addCAt13]);
    expect(removalFirst.added).toHaveLength(0);
    expect(removalFirst.rejected).toHaveLength(1);
    expect(
      removalFirst.snapshot.keys.find((k) => k.fingerprint === keyC.fingerprint),
    ).toBeUndefined();

    const addFirstThenRemoval = await validateRosterAdmission(
      [pinA, addB, addCAt13],
      [removeBAt14],
    );
    expect(addFirstThenRemoval.added).toHaveLength(1);
    expect(
      addFirstThenRemoval.snapshot.keys.find((k) => k.fingerprint === keyC.fingerprint),
    ).toBeDefined();
    expect(
      addFirstThenRemoval.snapshot.keys.find((k) => k.fingerprint === keyB.fingerprint)?.removedAt,
    ).toBe("2026-12-25T14:00:00.000Z");
  });

  it("checks multi-signer statements and never treats agent or swarm role keys as person", async () => {
    const keyPerson = await generateThrowawayKey(
      "Alice",
      "alice@example.test",
      "2026-12-25T10:00:00Z",
    );
    const keyAgent = await generateThrowawayKey("Bot", "bot@example.test", "2026-12-25T10:00:00Z");
    const keySwarm = await generateThrowawayKey(
      "Swarm",
      "swarm@example.test",
      "2026-12-25T10:00:00Z",
    );

    const roster = (
      await computeRosterFromLog([
        {
          kind: "key-add",
          pinned: true,
          person: "Alice",
          github: ["Alice"],
          role: "person",
          publicKey: keyPerson.publicKey,
          signedBy: null,
          armored: null,
          createdAt: "2026-12-25T11:00:00.000Z",
        },
        {
          kind: "key-add",
          pinned: true,
          person: "Bot",
          github: ["bot-gh"],
          role: "agent",
          publicKey: keyAgent.publicKey,
          signedBy: null,
          armored: null,
          createdAt: "2026-12-25T11:01:00.000Z",
        },
        {
          kind: "key-add",
          pinned: true,
          person: "Swarm",
          github: ["swarm-gh"],
          role: "swarm",
          publicKey: keySwarm.publicKey,
          signedBy: null,
          armored: null,
          createdAt: "2026-12-25T11:02:00.000Z",
        },
      ])
    ).snapshot;

    const multiStmt = makeStatement({
      signers: ["github:alice" as Signer, "domain:example.com" as Signer],
    });
    const sig = await signBytesWithOpenPgp(
      buildSignedBytes(multiStmt, "hello"),
      keyPerson.privateKey,
      multiStmt.date,
    );
    const verified = await verifyMessageSignature(
      { statement: multiStmt, armored: sig },
      "hello",
      roster,
    );
    expect(verified.verdict).toEqual({ is: "valid" });
    expect(verified.checkedSigners).toEqual(["github:alice"]);
    expect(verified.uncheckedSigners).toEqual(["domain:example.com"]);
    expect(
      messageStanding(
        {
          createdBy: "user",
          signature: {
            statement: multiStmt,
            armored: sig,
            fingerprint: verified.fingerprint,
            checkedAt: verified.checkedAt,
            verdict: verified.verdict,
          },
        },
        roster,
      ),
    ).toBe("person");

    for (const [roleKey, gh] of [
      [keyAgent, "github:bot-gh" as Signer],
      [keySwarm, "github:swarm-gh" as Signer],
    ] as const) {
      const stmt = makeStatement({ signers: [gh] });
      const roleSig = await signBytesWithOpenPgp(
        buildSignedBytes(stmt, "automated"),
        roleKey.privateKey,
        stmt.date,
      );
      const res = await verifyMessageSignature(
        { statement: stmt, armored: roleSig },
        "automated",
        roster,
      );
      expect(res.verdict).toEqual({ is: "valid" });
      expect(
        messageStanding(
          {
            createdBy: "user",
            signature: {
              statement: stmt,
              armored: roleSig,
              fingerprint: res.fingerprint,
              checkedAt: res.checkedAt,
              verdict: res.verdict,
            },
          },
          roster,
        ),
      ).toBe("agent");
    }
  });
});

describe("A9: bidirectional interoperability between openpgp and stock gpg", () => {
  const gpgAvailable = hasGpg();
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- A9 requires stock gpg on the host.
  const gpgIt = gpgAvailable ? it : it.skip;

  gpgIt("verifies both stock gpg and openpgp vectors here and in gpg --verify", async () => {
    const gnupgHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-a9-interop-"));
    NodeFS.chmodSync(gnupgHome, 0o700);
    const gpgEnv = { ...process.env, GNUPGHOME: gnupgHome, LC_ALL: "C" };
    const runGpg = (args: ReadonlyArray<string>, input?: Buffer | string) =>
      NodeChildProcess.spawnSync("gpg", ["--homedir", gnupgHome, "--batch", ...args], {
        env: gpgEnv,
        input,
      });

    try {
      const genGpg = runGpg([
        "--passphrase",
        "",
        "--pinentry-mode",
        "loopback",
        "--quick-generate-key",
        "Stock Gpg <gpg@example.test>",
        "ed25519",
        "sign",
        "never",
      ]);
      expect(genGpg.status, genGpg.stderr.toString("utf8")).toBe(0);
      const gpgPubArmored = runGpg(["--armor", "--export"]).stdout.toString("utf8");
      const gpgParsed = await inspectPublicKey(gpgPubArmored);
      expect(gpgParsed).not.toBeNull();

      const openpgpKey = await generateThrowawayKey(
        "OpenPGP Key",
        "openpgp@example.test",
        "2026-12-25T10:00:00Z",
      );
      const importOpenPgp = runGpg(["--import"], openpgpKey.publicKey);
      expect(importOpenPgp.status, importOpenPgp.stderr.toString("utf8")).toBe(0);

      const roster = (
        await computeRosterFromLog([
          {
            kind: "key-add",
            pinned: true,
            person: "Stock Gpg",
            github: ["gpg-user"],
            role: "person",
            publicKey: gpgPubArmored,
            signedBy: null,
            armored: null,
            createdAt: "2026-12-25T11:00:00.000Z",
          },
          {
            kind: "key-add",
            pinned: true,
            person: "OpenPGP User",
            github: ["openpgp-user"],
            role: "person",
            publicKey: openpgpKey.publicKey,
            signedBy: null,
            armored: null,
            createdAt: "2026-12-25T11:01:00.000Z",
          },
        ])
      ).snapshot;

      const vectors: ReadonlyArray<{
        readonly name: string;
        readonly text: string;
        readonly files: ReadonlyArray<{ readonly sha256: Sha256Hex; readonly name: string }>;
      }> = [
        {
          name: "leading dash, CRLF, emoji, spaces at line ends",
          text: "- first item\r\n-- second flag   \nemoji 🚀👨‍👩‍👧‍👦\t \nend",
          files: [],
        },
        {
          name: "empty text with files",
          text: "",
          files: [{ sha256: SHA_1, name: "attachment.pdf" }],
        },
      ];

      for (const vector of vectors) {
        const gpgStmt = makeStatement({
          signers: ["github:gpg-user" as Signer],
          files: [...vector.files],
          contextSha256: SHA_2,
        });
        const gpgBytes = buildSignedBytes(gpgStmt, vector.text);
        const gpgSigned = runGpg(
          [
            "--pinentry-mode",
            "loopback",
            "--passphrase",
            "",
            "--digest-algo",
            "SHA512",
            "--textmode",
            "--detach-sign",
            "--armor",
          ],
          Buffer.from(gpgBytes),
        );
        expect(gpgSigned.status, gpgSigned.stderr.toString("utf8")).toBe(0);
        const gpgArmored = gpgSigned.stdout.toString("utf8");

        const gpgCheckHere = await verifyMessageSignature(
          { statement: gpgStmt, armored: gpgArmored },
          vector.text,
          roster,
          {
            expectedTo: gpgStmt.to,
            expectedMessageId: gpgStmt.id,
            files: vector.files,
            hasContextExpectation: true,
            contextSha256: SHA_2,
          },
        );
        expect(gpgCheckHere.verdict, `gpg vector failed here: ${vector.name}`).toEqual({
          is: "valid",
        });
        expect(normalizeFingerprint(gpgCheckHere.fingerprint)).toBe(gpgParsed!.fingerprint);

        const gpgBlock = signedBlock.render(
          { statement: gpgStmt, text: vector.text, armored: gpgArmored },
          "gpg",
        );
        expect(runGpg(["--verify"], gpgBlock).status).toBe(0);

        const opgpStmt = makeStatement({
          signers: ["github:openpgp-user" as Signer],
          files: [...vector.files],
          contextSha256: SHA_2,
        });
        const opgpArmored = await signBytesWithOpenPgp(
          buildSignedBytes(opgpStmt, vector.text),
          openpgpKey.privateKey,
          opgpStmt.date,
        );

        const opgpCheckHere = await verifyMessageSignature(
          { statement: opgpStmt, armored: opgpArmored },
          vector.text,
          roster,
          {
            expectedTo: opgpStmt.to,
            expectedMessageId: opgpStmt.id,
            files: vector.files,
            hasContextExpectation: true,
            contextSha256: SHA_2,
          },
        );
        expect(opgpCheckHere.verdict, `openpgp vector failed here: ${vector.name}`).toEqual({
          is: "valid",
        });
        expect(normalizeFingerprint(opgpCheckHere.fingerprint)).toBe(openpgpKey.fingerprint);

        const opgpBlock = signedBlock.render(
          { statement: opgpStmt, text: vector.text, armored: opgpArmored },
          "gpg",
        );
        const opgpVerifyInGpg = runGpg(["--verify"], opgpBlock);
        expect(
          opgpVerifyInGpg.status,
          `openpgp vector failed in gpg --verify (${vector.name}): ${opgpVerifyInGpg.stderr.toString("utf8")}`,
        ).toBe(0);
      }
    } finally {
      NodeChildProcess.spawnSync("gpgconf", ["--homedir", gnupgHome, "--kill", "all"], {
        env: gpgEnv,
        stdio: "ignore",
      });
      NodeFS.rmSync(gnupgHome, { recursive: true, force: true });
    }
  });
});
