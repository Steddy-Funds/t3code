import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type PinnedRosterEntry,
  type SignedStatement,
} from "@t3tools/contracts";
import { buildRosterEntrySignedBytes, sha256Hex, signedBlock } from "@t3tools/shared/signedText";
import {
  computeRosterFromLog,
  inspectPublicKey,
  validateRosterAdmission,
  verifyMessageSignature,
} from "@t3tools/shared/signatureVerify";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import { generateKey, readKey, readSignature } from "openpgp";
import { describe, expect, it, vi } from "vite-plus/test";

import { generateOpenPgpModule } from "../../scripts/generate-openpgp.mts";
import { makeMobileOpenPgp, makeMobileOpenPgpCrypto } from "./openPgp";

const nodeCrypto = {
  CryptoDigestAlgorithm: { SHA1: "SHA-1", SHA256: "SHA-256", SHA384: "SHA-384", SHA512: "SHA-512" },
  getRandomValues: (bytes: Uint8Array) => NodeCrypto.randomFillSync(bytes),
  digest: (name: string, bytes: Uint8Array) => {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Expo requires a byte view.");
    return Promise.resolve(
      new Uint8Array(NodeCrypto.createHash(name).update(bytes).digest()).buffer,
    );
  },
};

const person = "Mobile Tester";
const github = "mobile-tester";
const wav = encodeSpeechWav({ s16le: new Uint8Array(3200).fill(36) });
const contextSha256 = sha256Hex("context");
const texts = ["hello\r\nworld\r\n", " spaces \t\n \t", "- dash\n-- שלום 🎧", ""];

async function signVectors() {
  for (const name of ["crypto", "window", "ReadableStream", "WritableStream", "TransformStream"]) {
    vi.stubGlobal(name, undefined);
  }
  try {
    const {
      generateMobileSigningKey,
      signRosterEntryPayload,
      signStatement,
      inspectMobilePublicKey,
    } = makeMobileOpenPgp(makeMobileOpenPgpCrypto(nodeCrypto));
    const key = await generateMobileSigningKey({ person, github });
    expect(await inspectMobilePublicKey(key.privateKey)).toBeNull();
    const pin: PinnedRosterEntry = {
      kind: "key-add",
      pinned: true,
      person,
      github: [github],
      role: "person",
      publicKey: key.publicKey,
      signedBy: null,
      armored: null,
      createdAt: key.createdAt,
    };
    const addition = await generateMobileSigningKey({ person: "Second Person", github: "second" });
    const entry = {
      kind: "key-add",
      pinned: false,
      person: addition.person,
      github: [addition.github],
      role: "person",
      publicKey: addition.publicKey,
      signedBy: key.fingerprint,
      createdAt: addition.createdAt,
    } as const;
    const rosterEntry = { ...entry, armored: await signRosterEntryPayload({ ...key, entry }) };
    const messages = [];
    const wavHash = bytesToHex(
      sha256.create().update(wav.subarray(0, 45)).update(wav.subarray(45)).digest(),
    );
    expect(wavHash).toBe(sha256Hex(wav));
    const voice = [{ name: "recording.wav", sha256: wavHash }];
    const file = [{ name: "document.txt", sha256: sha256Hex("test file") }];
    for (const text of texts) {
      for (const { kind, files } of [
        { kind: "message", files: voice },
        { kind: "message", files: [] },
        { kind: "confirm", files: file },
      ] as const) {
        const statement: SignedStatement = {
          version: 1,
          signers: [`github:${github}`],
          id: MessageId.make("mobile-id"),
          to: { environmentId: EnvironmentId.make("host"), threadId: ThreadId.make("thread") },
          kind,
          date: key.createdAt,
          ...(kind === "confirm" ? { sent: "2026-01-01T00:00:00.000Z" } : {}),
          files,
          contextSha256,
        };
        const armored = await signStatement({ ...key, statement, text });
        messages.push({ text, statement, armored });
      }
    }
    expect(globalThis.crypto).toBeUndefined();
    expect(globalThis.ReadableStream).toBeUndefined();
    expect("openpgp" in globalThis).toBe(false);
    return { pin, fingerprint: key.fingerprint, rosterEntry, messages };
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("mobile OpenPGP", () => {
  it("accepts a signing key created five seconds ahead of the local clock", async () => {
    const { publicKey } = await generateKey({
      type: "ecc",
      curve: "ed25519Legacy",
      config: { v6Keys: false },
      subkeys: [],
      userIDs: [{ name: person, email: "mobile-tester@users.noreply.github.com" }],
      date: DateTime.toDateUtc(DateTime.add(DateTime.nowUnsafe(), { seconds: 5 })),
    });
    const pgp = makeMobileOpenPgp(makeMobileOpenPgpCrypto(nodeCrypto));
    expect((await inspectPublicKey(publicKey))?.canSign).toBe(true);
    expect((await pgp.inspectMobilePublicKey(publicKey))?.canSign).toBe(true);
  });

  it("publishes complete factory files atomically across concurrent builds and rejects changed wrappers", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-pgp-factory-"));
    const dist = NodePath.join(root, "dist");
    const output = NodePath.join(root, "output");
    const source = NodePath.join(dist, "openpgp.min.js");
    const header = "/*! OpenPGP.js v6.3.3 - test */";
    const files = ["LICENSE", "index.js", "openpgp.min.js.map", "package.json"];
    try {
      NodeFS.mkdirSync(dist);
      NodeFS.mkdirSync(output);
      NodeFS.writeFileSync(source, header + "\r\nvar openpgp=function(){return {}}();");
      NodeFS.writeFileSync(NodePath.join(dist, "openpgp.min.js.map"), "{}");
      NodeFS.writeFileSync(NodePath.join(root, "LICENSE"), "license");
      for (const file of files) {
        const destination = NodePath.join(output, file);
        NodeFS.writeFileSync(destination, "old");
        NodeFS.linkSync(destination, NodePath.join(root, "previous-" + file));
      }
      await Promise.all(Array.from({ length: 4 }, () => generateOpenPgpModule(output, dist)));
      for (const file of files) {
        expect(NodeFS.readFileSync(NodePath.join(root, "previous-" + file), "utf8")).toBe("old");
        expect(NodeFS.readFileSync(NodePath.join(output, file), "utf8")).not.toBe("old");
      }
      expect(NodeFS.readdirSync(output).sort()).toEqual(files);
      const destination = NodePath.join(output, "index.js");
      NodeFS.unlinkSync(destination);
      NodeFS.mkdirSync(destination);
      await expect(generateOpenPgpModule(output, dist)).rejects.toThrow();
      expect(NodeFS.readdirSync(output).sort()).toEqual(files);
      NodeFS.writeFileSync(source, header + "\nwindow.openpgp = {};");
      await expect(generateOpenPgpModule(output, dist)).rejects.toThrow("Retest");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries factory initialization after a transient failure", async () => {
    const factory = await import("@t3tools/mobile-openpgp");
    using create = vi.spyOn(factory, "createMobileOpenPgp").mockImplementationOnce(() => {
      throw new Error("native startup failed");
    });
    const pgp = makeMobileOpenPgp(makeMobileOpenPgpCrypto(nodeCrypto));
    await expect(pgp.generateMobileSigningKey({ person, github })).rejects.toThrow(
      "native startup failed",
    );
    const key = await pgp.generateMobileSigningKey({ person, github });
    expect(key.fingerprint).toMatch(/^[0-9A-F]{40}$/);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("signs text, voice, confirmations and roster entries without WebCrypto or streams", async () => {
    const { pin, fingerprint, rosterEntry, messages } = await signVectors();
    const parsed = await inspectPublicKey(pin.publicKey);
    expect(parsed).toMatchObject({
      fingerprint,
      canSign: true,
      emails: ["mobile-tester@users.noreply.github.com"],
    });
    const publicKey = await readKey({ armoredKey: pin.publicKey });
    expect(publicKey.keyPacket.version).toBe(4);
    expect(publicKey.getUserIDs()).toEqual([
      "Mobile Tester <mobile-tester@users.noreply.github.com>",
    ]);
    expect(publicKey.subkeys).toHaveLength(0);
    const { snapshot } = await computeRosterFromLog([pin]);
    expect((await validateRosterAdmission([pin], [rosterEntry])).added).toEqual([rosterEntry]);
    expect(
      (await validateRosterAdmission([pin], [{ ...rosterEntry, role: "agent" }])).rejected,
    ).toHaveLength(1);

    for (const message of messages) {
      const { text, statement, armored } = message;
      const signature = await readSignature({ armoredSignature: armored });
      expect(signature.packets[0]).toMatchObject({
        signatureType: 1,
        publicKeyAlgorithm: 22,
        hashAlgorithm: 10,
      });
      const verified = await verifyMessageSignature(message, text, snapshot, {
        expectedTo: statement.to,
        expectedMessageId: statement.id,
        files: statement.files,
        contextSha256,
        sentAt: statement.sent,
      });
      expect(verified.verdict).toEqual({ is: "valid" });
      expect(verified.fingerprint).toBe(fingerprint);
    }
    const message = messages[0]!;
    const verify = (text: string, options?: Parameters<typeof verifyMessageSignature>[3]) =>
      verifyMessageSignature(message, text, snapshot, options).then((result) => result.verdict);
    expect(await verify(`${message.text}!`)).toEqual({ is: "bad", why: "mismatch" });
    const edited = wav.slice();
    edited[44] = 0;
    expect(
      await verify(message.text, { files: [{ name: "recording.wav", sha256: sha256Hex(edited) }] }),
    ).toEqual({ is: "bad", why: "file_changed" });
    expect(await verify(message.text, { contextSha256: sha256Hex("edited") })).toEqual({
      is: "bad",
      why: "context_changed",
    });
  });

  it("uses only the given byte range and propagates native failures", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const view = bytes.subarray(1, 3);
    const mobileOpenPgpCrypto = makeMobileOpenPgpCrypto({
      ...nodeCrypto,
      getRandomValues: (bytes) => bytes.fill(0),
    });
    const { subtle } = mobileOpenPgpCrypto;
    for (const name of ["SHA-1", "SHA-512"]) {
      const expected = NodeCrypto.createHash(name).update(view).digest("hex");
      expect(Buffer.from(await subtle.digest(name, view)).toString("hex")).toBe(expected);
      expect(Buffer.from(await subtle.digest({ name }, view)).toString("hex")).toBe(expected);
    }
    await expect(subtle.digest("UNKNOWN", view)).rejects.toThrow("Unsupported");
    expect(mobileOpenPgpCrypto.getRandomValues(view)).toBe(view);
    expect([...bytes]).toEqual([1, 0, 0, 4]);
    await expect(subtle.generateKey()).rejects.toMatchObject({ name: "NotSupportedError" });
    await expect(subtle.importKey()).rejects.toMatchObject({ name: "NotSupportedError" });
    const failure = new Error("digest unavailable");
    const broken = makeMobileOpenPgpCrypto({
      ...nodeCrypto,
      digest: () => Promise.reject(failure),
      getRandomValues: () => {
        throw new Error("RNG unavailable");
      },
    });
    await expect(broken.subtle.digest("SHA-512", view)).rejects.toBe(failure);
    const { generateMobileSigningKey } = makeMobileOpenPgp(broken);
    await expect(generateMobileSigningKey({ person, github })).rejects.toThrow("RNG unavailable");
  });

  const gpg = NodeFS.existsSync("/usr/bin/gpg") ? "/usr/bin/gpg" : "gpg";
  const hasGpg = NodeChildProcess.spawnSync(gpg, ["--version"], { stdio: "ignore" }).status === 0;
  it.skipIf(!hasGpg)(
    "verifies exported messages and detached roster proof with stock GnuPG",
    async () => {
      const { pin, rosterEntry, messages } = await signVectors();
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gpg-"));
      const run = (args: string[], input: string | Uint8Array) =>
        NodeChildProcess.spawnSync(
          gpg,
          ["--homedir", home, "--no-options", "--no-autostart", "--batch", ...args],
          { input },
        );
      try {
        expect(run(["--import"], pin.publicKey).status).toBe(0);
        for (const message of messages) {
          const block = signedBlock.render(message, "gpg");
          const result = run(["--verify"], block);
          expect(result.status, result.stderr.toString()).toBe(0);
          expect(run(["--verify"], block.replace("Id: mobile-id", "Id: changed")).status).toBe(1);
        }
        const detached = NodePath.join(home, "entry.asc");
        NodeFS.writeFileSync(detached, rosterEntry.armored);
        const proof = run(["--verify", detached, "-"], buildRosterEntrySignedBytes(rosterEntry));
        expect(proof.status, proof.stderr.toString()).toBe(0);
      } finally {
        NodeFS.rmSync(home, { recursive: true, force: true });
      }
    },
  );
});
