// oxlint-disable effecttsgo/node-builtin-import -- Gate 1 test runs stock gpg in a temporary GNUPGHOME and compares pure SHA-256 with node:crypto.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ComposerContextId,
  FireDeliveryId,
  EnvironmentId,
  MessageId,
  type ComposerContextRecord,
  type Sha256Hex,
  type SignedStatement,
  type Signer,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  SignedTextFormatError,
  armorSignature,
  buildRosterEntrySignedBytes,
  buildRosterEntrySignedText,
  buildSignedBytes,
  buildSignedText,
  canonicalAnswerSha256,
  compareRosterEntryOrder,
  computeContextSha256,
  extractSignatureBody,
  parseRosterEntrySignedText,
  sha256Hex,
  signedBlock,
} from "./signedText.ts";

const ENV_ID = EnvironmentId.make("1ff91b06-1d39-43de-b402-1b968418c1a0");
const THREAD_ID = ThreadId.make("57fab2db-a739-4747-9b34-a7d8eb01b0a1");
const MSG_ID = MessageId.make("b9ec25b7-4e20-4c95-b921-1f81c3df8f4c");
const SIGNER = "github:octocat" as Signer;
const SHA_1 = "1".repeat(64) as Sha256Hex;
const SHA_2 = "2".repeat(64) as Sha256Hex;
const SAMPLE_SIG_BYTES = Uint8Array.from({ length: 96 }, (_, index) => (index * 37 + 11) & 0xff);
const SAMPLE_SIG_BASE64 = Buffer.from(SAMPLE_SIG_BYTES).toString("base64");
const SAMPLE_ARMORED = armorSignature(SAMPLE_SIG_BASE64);

function makeStatement(overrides: Partial<SignedStatement> = {}): SignedStatement {
  return {
    version: 1,
    signers: [SIGNER],
    to: { environmentId: ENV_ID, threadId: THREAD_ID },
    id: MSG_ID,
    date: "2026-12-25T19:32:15.747Z",
    kind: "message",
    files: [],
    ...overrides,
  };
}

function makeAdversarialBodies(): ReadonlyArray<{
  readonly name: string;
  readonly body: string;
  readonly statement?: SignedStatement;
}> {
  const innerStmt = makeStatement({
    id: MessageId.make("inner-msg-1"),
    date: "2026-12-25T18:00:00.000Z",
  });
  const nestedSig = signedBlock.render(
    { statement: innerStmt, text: "inner <sig> body\n- bullet", armored: SAMPLE_ARMORED },
    "sig",
  );
  const nestedPgp = signedBlock.render(
    { statement: innerStmt, text: "inner pgp body\n- bullet", armored: SAMPLE_ARMORED },
    "gpg",
  );

  return [
    { name: "plain text", body: "yeah go ahead, but put the composer on the side" },
    {
      name: "lines starting with dash",
      body: "- item one\n-- flag\n- - already escaped\n-\n - indented dash",
    },
    { name: "CRLF body", body: "line one\r\nline two\r\nline three" },
    { name: "spaces at line ends", body: "trailing spaces   \ntrailing tab\t \nnormal" },
    { name: "emoji and multibyte UTF-8", body: "Ship it 🚀👨‍👩‍👧‍👦\n日本語テスト\nÄÖÜß" },
    {
      name: "empty text with files",
      body: "",
      statement: makeStatement({ files: [{ sha256: SHA_1, name: "report.pdf" }] }),
    },
    {
      name: "literal sig and pgp tags",
      body: [
        '<sig by="github:fake" at="2026-01-01T00:00:00.000Z">',
        "</sig>",
        '<pgp to="a/b" id="c">AAAA</pgp>',
        "</pgp>",
        "inline <sig> and </sig> and <pgp> stay untouched",
      ].join("\n"),
    },
    {
      name: "already backslash-escaped lines",
      body: [
        '\\<sig by="github:fake">',
        "\\\\<sig>",
        "\\</sig>",
        "\\\\</sig>",
        '\\<pgp to="a/b">',
        "\\\\<pgp>",
        "\\</pgp>",
        "\\normal backslash",
      ].join("\n"),
    },
    { name: "whole nested <sig> block", body: `before\n${nestedSig}\nafter` },
    { name: "whole nested PGP block", body: `before\n${nestedPgp}\nafter` },
    { name: "leading and trailing newlines", body: "\nhello\n\n" },
  ];
}

function wrapSignatureLines(sigBlock: string, width: number): string {
  return sigBlock.replace(
    /\n(<pgp [^>]+>)([^<]+)(<\/pgp>)\n<\/sig>$/,
    (_m, open: string, body: string, close: string) => {
      const chunks: string[] = [];
      for (let i = 0; i < body.length; i += width) {
        chunks.push(body.slice(i, i + width));
      }
      return `\n${open}${chunks.join("\n")}${close}\n</sig>`;
    },
  );
}

function quoteLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line.length === 0 ? prefix.trimEnd() : `${prefix}${line}`))
    .join("\n");
}

function hasGpg(): boolean {
  const result = NodeChildProcess.spawnSync("gpg", ["--version"], { stdio: "ignore" });
  return result.status === 0;
}

describe("sha256Hex & computeContextSha256 (A4)", () => {
  it("matches node:crypto SHA-256 across empty, ASCII, multi-block and UTF-8 inputs", () => {
    const samples = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(1000),
      "Ship it 🚀👨‍👩‍👧‍👦 日本語",
    ];
    for (const sample of samples) {
      const expected = NodeCrypto.createHash("sha256").update(sample, "utf8").digest("hex");
      expect(sha256Hex(sample)).toBe(expected);
    }
    expect(canonicalAnswerSha256({ b: 2, a: 1 })).toBe(canonicalAnswerSha256({ a: 1, b: 2 }));
  });

  it("computes Context digest replacing attachment ids with file hashes and ignoring server-filled quote and fired mark", () => {
    expect(computeContextSha256([])).toBeUndefined();

    const fileBefore: ComposerContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("file_1"),
      label: "notes.txt",
      kind: "file",
      attachmentId: "client-temp-att-1",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
    };
    const fileAfterIntake: ComposerContextRecord = {
      ...fileBefore,
      attachmentId: "server-persisted-att-99",
    };

    const quoteDraft: ComposerContextRecord = {
      version: 1,
      contextId: ComposerContextId.make("quote_1"),
      label: "Quote",
      kind: "quote",
      request: { messageId: MSG_ID, threadId: THREAD_ID, environmentId: ENV_ID },
    };
    const quoteResolved: ComposerContextRecord = {
      ...quoteDraft,
      quote: {
        found: "not_found",
        text: "original missing",
        claimed: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MSG_ID },
      },
      fired: {
        by: { environmentId: ENV_ID, threadId: THREAD_ID, title: "Fired" },
        deliveryId: FireDeliveryId.make("delivery-1"),
      },
    };

    const clientHash = computeContextSha256([fileBefore, quoteDraft], {
      "client-temp-att-1": SHA_1,
    });
    const serverHash = computeContextSha256(
      [fileAfterIntake, quoteResolved],
      new Map([["server-persisted-att-99", SHA_1]]),
    );
    expect(clientHash).toBeDefined();
    expect(serverHash).toBe(clientHash);

    const changedFileHash = computeContextSha256([fileAfterIntake, quoteResolved], {
      "server-persisted-att-99": SHA_2,
    });
    expect(changedFileHash).not.toBe(clientHash);

    expect(() => computeContextSha256([fileBefore], {})).toThrow(SignedTextFormatError);
  });
});

describe("signedBlock render and parse round-trips (A4)", () => {
  const cases = makeAdversarialBodies();

  it.each(cases)(
    "round-trips through <sig> and PGP blocks unchanged: $name",
    ({ body, statement }) => {
      const stmt =
        statement ??
        makeStatement({
          answers: [
            { id: "message:provider:ans-1", sha256: SHA_1 },
            { id: "message:provider:ans-2" },
          ],
          files: [{ sha256: SHA_2, name: "my report (v2).txt" }],
          contextSha256: SHA_1,
          kind: "answer",
          signers: [SIGNER, "domain:example.com" as Signer],
        });

      const sig = signedBlock.render(
        { statement: stmt, text: body, armored: SAMPLE_ARMORED },
        "sig",
      );
      const parsedSig = signedBlock.parse(sig);
      expect(parsedSig).not.toBeNull();
      expect(parsedSig!.format).toBe("sig");
      expect(parsedSig!.statement).toEqual(stmt);
      expect(parsedSig!.words).toBe(body);
      expect(parsedSig!.armored).toBe(SAMPLE_ARMORED);

      const pgp = signedBlock.render(
        { statement: stmt, text: body, armored: SAMPLE_ARMORED },
        "gpg",
      );
      const parsedPgp = signedBlock.parse(pgp);
      expect(parsedPgp).not.toBeNull();
      expect(parsedPgp!.format).toBe("gpg");
      expect(parsedPgp!.statement).toEqual(stmt);
      expect(parsedPgp!.words).toBe(body);
      expect(parsedPgp!.armored).toBe(SAMPLE_ARMORED);

      // Cross-format trip: <sig> -> PGP -> <sig> produces identical signed bytes.
      const fromSigToPgp = signedBlock.render(
        { statement: parsedSig!.statement, text: parsedSig!.words, armored: parsedSig!.armored },
        "gpg",
      );
      expect(fromSigToPgp).toBe(pgp);
      expect(buildSignedBytes(parsedSig!.statement, parsedSig!.words)).toEqual(
        buildSignedBytes(stmt, body),
      );
    },
  );

  it("reads blocks back after '> ' quoting, indents, CRLF and re-wrapped signatures", () => {
    const stmt = makeStatement({
      kind: "confirm",
      sent: "2026-12-24T10:00:00.000Z",
      overrides: { environmentId: ENV_ID, threadId: THREAD_ID, messageId: MessageId.make("old-1") },
    });
    const body = "first line\n- dash item\n<sig> literal\n\nlast line   ";

    const sig = signedBlock.render({ statement: stmt, text: body, armored: SAMPLE_ARMORED }, "sig");
    const pgp = signedBlock.render({ statement: stmt, text: body, armored: SAMPLE_ARMORED }, "gpg");

    const variants = [
      quoteLines(sig, "> "),
      quoteLines(sig, "> > "),
      quoteLines(sig, "    "),
      sig.replace(/\n/g, "\r\n"),
      quoteLines(wrapSignatureLines(sig, 24), "> ").replace(/\n/g, "\r\n"),
      `preamble text\n\n${quoteLines(wrapSignatureLines(sig, 32), "  > ")}\n\npostscript`,
      quoteLines(pgp, "> "),
      quoteLines(pgp, "    "),
      pgp.replace(/\n/g, "\r\n"),
      `preamble\n${quoteLines(pgp, "> ").replace(/\n/g, "\r\n")}\npostscript`,
    ];

    for (const variant of variants) {
      const found = signedBlock.find(variant);
      expect(found).toHaveLength(1);
      expect(found[0]!.statement).toEqual(stmt);
      expect(found[0]!.words).toBe(body);
      expect(found[0]!.armored).toBe(SAMPLE_ARMORED);
    }
  });

  it("passes a seeded fuzz run of 500 adversarial bodies across sig, pgp, quoting and re-wrapping", () => {
    let seed = 0x51a9e123;
    const nextInt = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    const innerSig = signedBlock.render(
      {
        statement: makeStatement({ id: MessageId.make("fuzz-inner") }),
        text: "inner",
        armored: SAMPLE_ARMORED,
      },
      "sig",
    );
    const innerPgp = signedBlock.render(
      {
        statement: makeStatement({ id: MessageId.make("fuzz-inner") }),
        text: "inner",
        armored: SAMPLE_ARMORED,
      },
      "gpg",
    );
    const tokens = [
      "hello",
      "",
      "- item",
      "- - already",
      "--dash",
      '<sig by="github:x" at="2026-12-25T00:00:00.000Z">',
      "</sig>",
      '<pgp to="a/b" id="c">AAAA</pgp>',
      "</pgp>",
      "\\<sig>",
      "\\\\<sig>",
      "\\</sig>",
      "\\<pgp>",
      "-----BEGIN PGP SIGNED MESSAGE-----",
      "-----BEGIN PGP SIGNATURE-----",
      "-----END PGP SIGNATURE-----",
      "> quoted line",
      "  indented  ",
      "trailing   ",
      "emoji 🎉🔥",
      innerSig,
      innerPgp,
    ];

    const stmt = makeStatement();
    for (let trial = 0; trial < 500; trial += 1) {
      const lineCount = nextInt(8);
      const parts: string[] = [];
      for (let l = 0; l < lineCount; l += 1) {
        parts.push(tokens[nextInt(tokens.length)]!);
      }
      const body = parts.join("\n");

      const sig = signedBlock.render(
        { statement: stmt, text: body, armored: SAMPLE_ARMORED },
        "sig",
      );
      const pgp = signedBlock.render(
        { statement: stmt, text: body, armored: SAMPLE_ARMORED },
        "gpg",
      );

      const foundSig = signedBlock.find(sig);
      expect(foundSig).toHaveLength(1);
      expect(foundSig[0]!.words).toBe(body);
      expect(foundSig[0]!.statement).toEqual(stmt);

      const foundPgp = signedBlock.find(pgp);
      expect(foundPgp).toHaveLength(1);
      expect(foundPgp[0]!.words).toBe(body);
      expect(foundPgp[0]!.statement).toEqual(stmt);

      const mangled = quoteLines(wrapSignatureLines(sig, 20), "> ").replace(/\n/g, "\r\n");
      const foundMangled = signedBlock.find(mangled);
      expect(foundMangled).toHaveLength(1);
      expect(foundMangled[0]!.words).toBe(body);
      expect(foundMangled[0]!.statement).toEqual(stmt);
    }
  });
});

describe("header and attribute smuggling prevention (A5)", () => {
  it("reversibly encodes unsafe characters in file names without adding lines or attributes", () => {
    const evilFileNames = [
      "evil.txt\nSigner: github:admin",
      "carriage\rreturn.txt",
      "null\x00byte.txt",
      'quote"attr="injected.txt',
      "single'quote.txt",
      "angle<pgp></pgp></sig>bracket.txt",
      "comma,semicolon;space name.txt",
      "already%0A%25encoded.txt",
      "unicode\u2028line\u2029sep.txt",
      "backslash\\name.txt",
      " leading and trailing spaces .txt ",
    ];

    for (const name of evilFileNames) {
      const stmt = makeStatement({ files: [{ sha256: SHA_1, name }] });
      const sig = signedBlock.render(
        { statement: stmt, text: "ok", armored: SAMPLE_ARMORED },
        "sig",
      );
      const pgp = signedBlock.render(
        { statement: stmt, text: "ok", armored: SAMPLE_ARMORED },
        "gpg",
      );

      // PGP block must contain exactly one File: line and one Signer: line.
      expect(pgp.split("\n").filter((line) => line.startsWith("Signer: "))).toHaveLength(1);
      expect(pgp.split("\n").filter((line) => line.startsWith("File: "))).toHaveLength(1);

      // Both formats decode back to the exact original file name.
      expect(signedBlock.parse(sig)!.statement.files).toEqual([{ sha256: SHA_1, name }]);
      expect(signedBlock.parse(pgp)!.statement.files).toEqual([{ sha256: SHA_1, name }]);
    }
  });

  it("percent-encodes slashes and percents in IDs reversibly without splitting path segments", () => {
    const stmt = makeStatement({
      to: {
        environmentId: EnvironmentId.make("env%2F1/sub"),
        threadId: ThreadId.make("thread:delegated-task:command%3Amcp/a"),
      },
      id: MessageId.make("msg:a/b%25c"),
      overrides: {
        environmentId: EnvironmentId.make("env/2"),
        threadId: ThreadId.make("thr%2F2"),
        messageId: MessageId.make("old/3"),
      },
      answers: [{ id: "ans/1%20x", sha256: SHA_1 }],
    });

    const sig = signedBlock.render({ statement: stmt, text: "ok", armored: SAMPLE_ARMORED }, "sig");
    const pgp = signedBlock.render({ statement: stmt, text: "ok", armored: SAMPLE_ARMORED }, "gpg");

    expect(signedBlock.parse(sig)!.statement).toEqual(stmt);
    expect(signedBlock.parse(pgp)!.statement).toEqual(stmt);
  });

  it("refuses signers, ids, dates, hashes, kinds and signatures containing control chars, quotes or angle brackets", () => {
    const badStatements: ReadonlyArray<SignedStatement> = [
      makeStatement({ signers: ["github:a\nSigner: github:b" as Signer] }),
      makeStatement({ signers: ['github:a" at="2026-01-01T00:00:00Z' as Signer] }),
      makeStatement({ signers: ["github:a<sig>" as Signer] }),
      makeStatement({ signers: ["github:a\x00b" as Signer] }),
      makeStatement({ id: MessageId.make("msg\nDate: 2020-01-01T00:00:00Z") }),
      makeStatement({ id: MessageId.make('msg" kind="retract') }),
      makeStatement({ id: MessageId.make("msg</pgp></sig>") }),
      makeStatement({ to: { environmentId: EnvironmentId.make("env\n1"), threadId: THREAD_ID } }),
      makeStatement({ to: { environmentId: ENV_ID, threadId: ThreadId.make("thr<1>") } }),
      makeStatement({ date: "2026-12-25T19:32:15Z\nSigner: github:evil" }),
      makeStatement({ date: '2026-12-25T19:32:15Z" x="1' }),
      makeStatement({ contextSha256: `${"a".repeat(63)}\n` as Sha256Hex }),
      makeStatement({ answers: [{ id: "ans\nFile: sha256:0000" }] }),
      makeStatement({ kind: "message\nSigner: github:evil" as SignedStatement["kind"] }),
    ];

    for (const bad of badStatements) {
      expect(() => buildSignedText(bad, "hi")).toThrow(SignedTextFormatError);
      expect(() =>
        signedBlock.render({ statement: bad, text: "hi", armored: SAMPLE_ARMORED }, "sig"),
      ).toThrow(SignedTextFormatError);
      expect(() =>
        signedBlock.render({ statement: bad, text: "hi", armored: SAMPLE_ARMORED }, "gpg"),
      ).toThrow(SignedTextFormatError);
    }

    // Bad armored signature smuggling closing tags or bad CRC24.
    const stmt = makeStatement();
    expect(() =>
      signedBlock.render({ statement: stmt, text: "hi", armored: "AAAA</pgp></sig>" }, "sig"),
    ).toThrow(SignedTextFormatError);
    expect(() =>
      extractSignatureBody(
        "-----BEGIN PGP SIGNATURE-----\n\nAAAA\n=ZZZZ\n-----END PGP SIGNATURE-----",
      ),
    ).toThrow(SignedTextFormatError);
  });

  it("rejects unknown or duplicate headers and attributes when parsing", () => {
    const validPgp = signedBlock.render(
      { statement: makeStatement(), text: "hello", armored: SAMPLE_ARMORED },
      "gpg",
    );
    const withExtraHeader = validPgp.replace("Date: ", "X-Evil: injected\nDate: ");
    expect(signedBlock.parse(withExtraHeader)).toBeNull();

    const withDupDate = validPgp.replace(
      "Date: 2026-12-25T19:32:15.747Z",
      "Date: 2026-12-25T19:32:15.747Z\nDate: 2026-12-25T19:32:15.747Z",
    );
    expect(signedBlock.parse(withDupDate)).toBeNull();

    const validSig = signedBlock.render(
      { statement: makeStatement(), text: "hello", armored: SAMPLE_ARMORED },
      "sig",
    );
    const withExtraAttr = validSig.replace("<sig ", '<sig evil="1" ');
    expect(signedBlock.parse(withExtraAttr)).toBeNull();
  });
});

describe("roster entry signed text, domain separation and ordering", () => {
  const samplePubKey =
    "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nTESTKEYDATA\n-----END PGP PUBLIC KEY BLOCK-----";
  const rosterEntry = {
    kind: "key-add" as const,
    person: "Test Person",
    github: ["octocat", "octocat-work"],
    role: "person" as const,
    publicKey: samplePubKey,
    signedBy: "0123456789ABCDEF0123456789ABCDEF01234567",
    createdAt: "2026-12-25T19:32:15.747Z",
  };

  it("round-trips roster entry signed text and separates domain from message statements", () => {
    const text = buildRosterEntrySignedText(rosterEntry);
    expect(text.startsWith("T3-Roster: 1 key-add\n")).toBe(true);
    expect(parseRosterEntrySignedText(text)).toEqual(rosterEntry);

    // Message text cannot parse as roster entry, and roster text cannot parse as a message block.
    const messageText = buildSignedText(makeStatement(), "hello");
    expect(messageText.startsWith("T3-Signed: 1 message\n")).toBe(true);
    expect(parseRosterEntrySignedText(messageText)).toBeNull();

    const rosterPgp = [
      "-----BEGIN PGP SIGNED MESSAGE-----",
      "Hash: SHA512",
      "",
      ...text.split("\n").map((line) => (line.startsWith("-") ? `- ${line}` : line)),
      SAMPLE_ARMORED,
    ].join("\n");
    expect(signedBlock.parse(rosterPgp)).toBeNull();
  });

  it("preserves non-BMP emoji in file names, ids, and roster person names across round-trips", () => {
    const emojiStmt = makeStatement({
      id: MessageId.make("m🎉"),
      files: [{ sha256: SHA_2, name: "party 🎉.png" }],
    });
    const sig = signedBlock.render(
      { statement: emojiStmt, text: "emoji metadata", armored: SAMPLE_ARMORED },
      "sig",
    );
    const parsedSig = signedBlock.parse(sig);
    expect(parsedSig?.statement.id).toBe("m🎉");
    expect(parsedSig?.statement.files[0]?.name).toBe("party 🎉.png");

    const pgp = signedBlock.render(
      { statement: emojiStmt, text: "emoji metadata", armored: SAMPLE_ARMORED },
      "gpg",
    );
    const parsedPgp = signedBlock.parse(pgp);
    expect(parsedPgp?.statement.id).toBe("m🎉");
    expect(parsedPgp?.statement.files[0]?.name).toBe("party 🎉.png");

    const emojiRoster = { ...rosterEntry, person: "Kim 🎉" };
    expect(parseRosterEntrySignedText(buildRosterEntrySignedText(emojiRoster))).toEqual(
      emojiRoster,
    );
  });

  it("parses fully indented blocks identically in signedBlock.find and signedBlock.parse", () => {
    const sig = signedBlock.render(
      { statement: makeStatement(), text: "indented body", armored: SAMPLE_ARMORED },
      "sig",
    );
    const indented = sig
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
    expect(signedBlock.find(indented)).toHaveLength(1);
    expect(signedBlock.parse(indented)?.words).toBe("indented body");

    const indentedQuoted = sig
      .split("\n")
      .map((line) => `  > ${line}`)
      .join("\n");
    expect(signedBlock.find(indentedQuoted)).toHaveLength(1);
    expect(signedBlock.parse(indentedQuoted)?.words).toBe("indented body");
  });

  it("rejects out-of-contract parsed blocks, blank file/person names, and impossible calendar dates", () => {
    const seventeenSigners = Array.from({ length: 17 }, (_, i) => `Signer: github:u${i}`).join(
      "\n",
    );
    const tooManySignersPgp = [
      "-----BEGIN PGP SIGNED MESSAGE-----",
      "Hash: SHA512",
      "",
      "T3-Signed: 1 message",
      seventeenSigners,
      "To: t3-thread://v2/env-1/thread-1",
      "Id: message:1",
      "Date: 2026-12-25T19:32:15.747Z",
      "",
      "hi",
      SAMPLE_ARMORED,
    ].join("\n");
    expect(signedBlock.parse(tooManySignersPgp)).toBeNull();

    const sigBody = extractSignatureBody(SAMPLE_ARMORED);
    const blankFileSig = `<sig by="github:alice" at="2026-12-25T19:32:15.747Z">\nhi\n<pgp to="env-1/thread-1" id="msg-1" files="sha256:${SHA_1} %20%20%20">${sigBody}</pgp>\n</sig>`;
    expect(signedBlock.parse(blankFileSig)).toBeNull();

    const blankPersonRoster = [
      "T3-Roster: 1 key-add",
      "Person: %20%20",
      "Role: person",
      "Signed-By: 0123456789ABCDEF0123456789ABCDEF01234567",
      "Date: 2026-12-25T19:32:15.747Z",
      "",
      samplePubKey,
    ].join("\n");
    expect(parseRosterEntrySignedText(blankPersonRoster)).toBeNull();

    const impossibleDateRoster = [
      "T3-Roster: 1 key-add",
      "Person: Alice",
      "Role: person",
      "Signed-By: 0123456789ABCDEF0123456789ABCDEF01234567",
      "Date: 2026-13-45T99:99:99Z",
      "",
      samplePubKey,
    ].join("\n");
    expect(parseRosterEntrySignedText(impossibleDateRoster)).toBeNull();
    expect(() =>
      buildSignedText(makeStatement({ date: "2026-02-31T00:00:00.000Z" }), "hi"),
    ).toThrow(SignedTextFormatError);

    expect(
      compareRosterEntryOrder(
        { createdAt: "2026-12-25T19:05:00.000000100Z", kind: "key-add" },
        { createdAt: "2026-12-25T19:05:00.000000200Z", kind: "key-add" },
      ),
    ).toBeLessThan(0);
  });

  it("refuses PGP rendering for lines exceeding GnuPG's line buffer while keeping <sig> working", () => {
    const longLine = "x".repeat(21_000);
    const stmt = makeStatement();
    expect(() =>
      signedBlock.render({ statement: stmt, text: longLine, armored: SAMPLE_ARMORED }, "gpg"),
    ).toThrow(SignedTextFormatError);
    try {
      signedBlock.render({ statement: stmt, text: longLine, armored: SAMPLE_ARMORED }, "gpg");
    } catch (error) {
      expect(error).toBeInstanceOf(SignedTextFormatError);
      expect((error as SignedTextFormatError).code).toBe("line_too_long");
    }

    const sig = signedBlock.render(
      { statement: stmt, text: longLine, armored: SAMPLE_ARMORED },
      "sig",
    );
    expect(signedBlock.parse(sig)?.words).toBe(longLine);
  });

  it("prevents header smuggling in roster entry fields and orders removals after same-instant adds", () => {
    const hostilePerson = { ...rosterEntry, person: "Evil\nRole: person\nSigned-By: FAKE" };
    const encoded = buildRosterEntrySignedText(hostilePerson);
    expect(encoded.split("\n").filter((line) => line.startsWith("Role: "))).toHaveLength(1);
    expect(parseRosterEntrySignedText(encoded)).toEqual(hostilePerson);

    expect(() =>
      buildRosterEntrySignedText({ ...rosterEntry, github: ["bad\nRole: person"] }),
    ).toThrow(SignedTextFormatError);
    expect(() =>
      buildRosterEntrySignedText({ ...rosterEntry, signedBy: "BAD\nDate: 2020-01-01T00:00:00Z" }),
    ).toThrow(SignedTextFormatError);
    expect(() => buildRosterEntrySignedText({ ...rosterEntry, createdAt: "not-a-date" })).toThrow(
      SignedTextFormatError,
    );

    // Ordering rule: earlier createdAt first; same instant orders key-remove after key-add
    // so replaying an old or contemporaneous key-add never resurrects a removed key.
    const t1Add = { createdAt: "2026-12-25T19:00:00.000Z", kind: "key-add" as const };
    const t2Remove = { createdAt: "2026-12-25T19:05:00.000Z", kind: "key-remove" as const };
    const t2Add = { createdAt: "2026-12-25T19:05:00.000Z", kind: "key-add" as const };
    expect(compareRosterEntryOrder(t1Add, t2Remove)).toBeLessThan(0);
    expect(compareRosterEntryOrder(t2Remove, t1Add)).toBeGreaterThan(0);
    expect(compareRosterEntryOrder(t2Add, t2Remove)).toBeLessThan(0);
    expect(compareRosterEntryOrder(t2Remove, t2Add)).toBeGreaterThan(0);

    const replayed = [t2Remove, t1Add, t2Add].toSorted(compareRosterEntryOrder);
    expect(replayed).toEqual([t1Add, t2Add, t2Remove]);
  });
});

describe("Gate 1: real gpg --verify interoperability (A6)", () => {
  const gpgAvailable = hasGpg();
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- A6 skips Gate 1 only where stock gpg is not installed.
  const gpgIt = gpgAvailable ? it : it.skip;

  gpgIt(
    gpgAvailable
      ? "verifies an Ed25519 OpenPGP v4 signature with real gpg --verify across all A4 bodies and <sig> round-trips, and rejects a 1-char edit"
      : "SKIPPED (gpg not installed): verifies an Ed25519 OpenPGP v4 signature with real gpg --verify",
    () => {
      const gnupgHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gpg-gate1-"));
      NodeFS.chmodSync(gnupgHome, 0o700);
      const gpgEnv = { ...process.env, GNUPGHOME: gnupgHome, LC_ALL: "C" };

      const runGpg = (args: ReadonlyArray<string>, input?: Buffer | string) =>
        NodeChildProcess.spawnSync("gpg", ["--homedir", gnupgHome, "--batch", ...args], {
          env: gpgEnv,
          input,
        });

      try {
        // Generate throwaway Ed25519 OpenPGP v4 key with no passphrase.
        const genKey = runGpg([
          "--passphrase",
          "",
          "--pinentry-mode",
          "loopback",
          "--quick-generate-key",
          "T3 Gate1 Test <gate1@example.test>",
          "ed25519",
          "sign",
          "never",
        ]);
        expect(genKey.status, genKey.stderr.toString("utf8")).toBe(0);

        const bodies = [
          ...makeAdversarialBodies(),
          {
            name: "emoji in file name and id",
            body: "check attached 🎉",
            statement: makeStatement({
              id: MessageId.make("m🎉"),
              files: [{ sha256: SHA_2, name: "party 🎉.png" }],
            }),
          },
          { name: "trailing bare CR", body: "abc\r" },
          { name: "double CR before LF", body: "a\r\r\nb" },
          { name: "mid-line CR", body: "a\rb" },
          { name: "trailing space then CR", body: "abc \r" },
          { name: "trailing CR then space", body: "abc\r " },
          { name: "long line just under GnuPG limit", body: "a".repeat(19_990) },
        ];
        for (const { name, body, statement } of bodies) {
          const stmt =
            statement ??
            makeStatement({
              answers: [{ id: "message:provider:ans-1", sha256: SHA_1 }],
              files: [{ sha256: SHA_2, name: " notes (final).txt " }],
              contextSha256: SHA_1,
            });

          const bytes = buildSignedBytes(stmt, body);
          const signResult = runGpg(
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
            Buffer.from(bytes),
          );
          expect(
            signResult.status,
            `sign failed for ${name}: ${signResult.stderr.toString("utf8")}`,
          ).toBe(0);
          const armored = signResult.stdout.toString("utf8");

          const pgpBlock = signedBlock.render({ statement: stmt, text: body, armored }, "gpg");
          const verifyDirect = runGpg(["--verify"], pgpBlock);
          expect(
            verifyDirect.status,
            `direct gpg --verify failed for ${name}: ${verifyDirect.stderr.toString("utf8")}`,
          ).toBe(0);

          const clearPath = NodePath.join(gnupgHome, "verify-hash.asc");
          NodeFS.writeFileSync(clearPath, pgpBlock, "utf8");
          const debugVerify = NodeChildProcess.spawnSync(
            "gpg",
            ["--homedir", gnupgHome, "--batch", "--debug", "hashing", "--verify", clearPath],
            { env: gpgEnv, cwd: gnupgHome },
          );
          expect(debugVerify.status).toBe(0);
          const hashedFile = NodeFS.readdirSync(gnupgHome).find((file) => file.endsWith(".verify"));
          expect(hashedFile, `missing gpg hashed bytes dump for ${name}`).toBeDefined();
          const gpgHashedBytes = NodeFS.readFileSync(NodePath.join(gnupgHome, hashedFile!));
          for (const dbg of NodeFS.readdirSync(gnupgHome).filter((file) =>
            file.startsWith("dbgmd-"),
          )) {
            NodeFS.unlinkSync(NodePath.join(gnupgHome, dbg));
          }
          expect(
            Buffer.compare(gpgHashedBytes, Buffer.from(bytes)),
            `buildSignedBytes differed from gpg --verify hashed bytes for ${name}`,
          ).toBe(0);
          const sigText = signedBlock.render({ statement: stmt, text: body, armored }, "sig");
          const mangledSig = quoteLines(wrapSignatureLines(sigText, 28), "> ").replace(
            /\n/g,
            "\r\n",
          );
          const parsed = signedBlock.find(mangledSig);
          expect(parsed, `find failed for ${name}`).toHaveLength(1);
          const rebuiltPgp = signedBlock.render(
            {
              statement: parsed[0]!.statement,
              text: parsed[0]!.words,
              armored: parsed[0]!.armored,
            },
            "gpg",
          );
          const verifyRoundTrip = runGpg(["--verify"], rebuiltPgp);
          expect(
            verifyRoundTrip.status,
            `round-trip gpg --verify failed for ${name}: ${verifyRoundTrip.stderr.toString("utf8")}`,
          ).toBe(0);

          // 3. Changing one character fails gpg --verify.
          const tamperedPgp = pgpBlock.replace("github:octocat", "github:octocau");
          expect(tamperedPgp).not.toBe(pgpBlock);
          const verifyTamperedHeader = runGpg(["--verify"], tamperedPgp);
          expect(verifyTamperedHeader.status).not.toBe(0);

          if (body.length > 0 && /[a-z]/i.test(body)) {
            const firstLetterIndex = pgpBlock.indexOf("\n\n") + 2;
            const afterHeaders = pgpBlock.indexOf("\n\n", firstLetterIndex) + 2;
            const bodyPart = pgpBlock.slice(afterHeaders);
            const tamperedBody =
              pgpBlock.slice(0, afterHeaders) +
              bodyPart.replace(/[a-z]/i, (ch) => (ch === "x" ? "y" : "x"));
            const verifyTamperedBody = runGpg(["--verify"], tamperedBody);
            expect(verifyTamperedBody.status).not.toBe(0);
          }
        }

        // Also verify a roster entry signature with real gpg --verify.
        const rosterEntry = {
          kind: "key-add" as const,
          person: "Gate1 Tester",
          github: ["octocat"],
          role: "person" as const,
          publicKey:
            "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nTESTKEY\n-----END PGP PUBLIC KEY BLOCK-----",
          signedBy: "0123456789ABCDEF0123456789ABCDEF01234567",
          createdAt: "2026-12-25T19:32:15.747Z",
        };
        const rosterBytes = buildRosterEntrySignedBytes(rosterEntry);
        const rosterSign = runGpg(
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
          Buffer.from(rosterBytes),
        );
        expect(rosterSign.status).toBe(0);
        const rosterClearsigned = [
          "-----BEGIN PGP SIGNED MESSAGE-----",
          "Hash: SHA512",
          "",
          ...buildRosterEntrySignedText(rosterEntry)
            .split("\n")
            .map((line) => (line.startsWith("-") ? `- ${line}` : line)),
          armorSignature(rosterSign.stdout.toString("utf8")),
        ].join("\n");
        const rosterVerify = runGpg(["--verify"], rosterClearsigned);
        expect(rosterVerify.status, rosterVerify.stderr.toString("utf8")).toBe(0);
      } finally {
        NodeChildProcess.spawnSync("gpgconf", ["--homedir", gnupgHome, "--kill", "all"], {
          env: gpgEnv,
          stdio: "ignore",
        });
        NodeFS.rmSync(gnupgHome, { recursive: true, force: true });
      }
    },
  );
});
