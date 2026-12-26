import * as Schema from "effect/Schema";
import {
  type ComposerContextRecord,
  EnvironmentId,
  MessageId,
  type RosterEntryKind,
  type RosterRole,
  SHA256_HEX_PATTERN,
  SIGNED_STATEMENT_KINDS,
  SIGNER_PATTERN,
  type Sha256Hex,
  type SignedAnswerRef,
  type SignedFileRef,
  type SignedStatement,
  type SignedStatementKind,
  type Signer,
  ThreadId,
} from "@t3tools/contracts";

import { stableStringify } from "./relaySigning.ts";

export class SignedTextFormatError extends Schema.TaggedError<SignedTextFormatError>()(
  "SignedTextFormatError",
  {
    code: Schema.Literals([
      "invalid_field",
      "invalid_armored",
      "missing_attachment_hash",
      "line_too_long",
    ]),
    message: Schema.String,
  },
) {}

const PGP_MAX_LINE_BYTES = 19_990;

function formatError(code: SignedTextFormatError["code"], message: string): SignedTextFormatError {
  return new SignedTextFormatError({ code, message });
}

export interface SignedMessageRenderInput {
  readonly statement: SignedStatement;
  readonly text: string;
  readonly armored: string;
}

export interface FoundSignedBlock {
  readonly format: "sig" | "gpg";
  readonly start: number;
  readonly end: number;
  readonly statement: SignedStatement;
  readonly words: string;
  readonly armored: string;
}

const ISO_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const FORBIDDEN_ID_CHARS = /[\s\x00-\x1f\x7f"'<>\\,;]/;
const SIG_BODY_ESCAPE_PATTERN = /^\\*(?:<sig|<\/sig|<pgp|<\/pgp)/i;
const SIG_BODY_UNESCAPE_PATTERN = /^\\+(?:<sig|<\/sig|<pgp|<\/pgp)/i;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const CRC24_LINE_PATTERN = /^=([A-Za-z0-9+/]{4})$/;
const SIGNED_STATEMENT_KIND_SET: ReadonlySet<string> = new Set(SIGNED_STATEMENT_KINDS);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

// Pure FIPS 180-4 SHA-256 so signedText works synchronously across Node, browsers, and Hermes without crypto libs.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(input: string | Uint8Array): Sha256Hex {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("") as Sha256Hex;
}

export function canonicalAnswerSha256(value: unknown): Sha256Hex {
  return sha256Hex(typeof value === "string" ? value : stableStringify(value));
}

export function computeContextSha256(
  records: ReadonlyArray<ComposerContextRecord>,
  attachmentHashes: ReadonlyMap<string, Sha256Hex> | Readonly<Record<string, Sha256Hex>> = {},
): Sha256Hex | undefined {
  if (records.length === 0) return undefined;
  const hashMap = attachmentHashes instanceof Map ? attachmentHashes : null;
  const hashRecord =
    hashMap === null ? (attachmentHashes as Readonly<Record<string, Sha256Hex>>) : null;
  const getHash = (attachmentId: string): Sha256Hex | undefined =>
    hashMap !== null
      ? hashMap.get(attachmentId)
      : hashRecord !== null && Object.hasOwn(hashRecord, attachmentId)
        ? hashRecord[attachmentId]
        : undefined;

  const normalized = records.map((record) => {
    if (record.kind === "quote" && "request" in record) {
      return {
        version: record.version,
        contextId: record.contextId,
        label: record.label,
        kind: record.kind,
        request: record.request,
      };
    }
    if ((record.kind === "image" || record.kind === "file") && "attachmentId" in record) {
      const hash = getHash(record.attachmentId);
      if (hash === undefined) {
        throw formatError(
          "missing_attachment_hash",
          `Missing SHA-256 hash for attachment "${record.attachmentId}".`,
        );
      }
      validateSha256(hash, `attachment hash for ${record.attachmentId}`);
      const { attachmentId: _ignored, ...rest } = record;
      return { ...rest, fileSha256: hash };
    }
    return record;
  });

  return sha256Hex(stableStringify(normalized));
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_DECODE[BASE64_ALPHABET.charCodeAt(i)] = i;
}

function decodeBase64Bytes(base64: string): Uint8Array {
  if (base64.length === 0 || base64.length % 4 !== 0 || !BASE64_PATTERN.test(base64)) {
    throw formatError("invalid_armored", "PGP signature payload is not valid base64.");
  }
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((base64.length / 4) * 3 - padding);
  let outOffset = 0;
  for (let i = 0; i < base64.length; i += 4) {
    const c0 = BASE64_DECODE[base64.charCodeAt(i)]!;
    const c1 = BASE64_DECODE[base64.charCodeAt(i + 1)]!;
    const c2 = base64[i + 2] === "=" ? 0 : BASE64_DECODE[base64.charCodeAt(i + 2)]!;
    const c3 = base64[i + 3] === "=" ? 0 : BASE64_DECODE[base64.charCodeAt(i + 3)]!;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outOffset++] = (triple >>> 16) & 0xff;
    if (base64[i + 2] !== "=") out[outOffset++] = (triple >>> 8) & 0xff;
    if (base64[i + 3] !== "=") out[outOffset++] = triple & 0xff;
  }
  return out;
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >>> 18) & 0x3f];
    out += BASE64_ALPHABET[(triple >>> 12) & 0x3f];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >>> 6) & 0x3f] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 0x3f] : "=";
  }
  return out;
}

// RFC 4880 Section 6.1 CRC-24 for OpenPGP ASCII armor checksums.
function crc24Base64(bytes: Uint8Array): string {
  let crc = 0xb704ce;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]! << 16;
    for (let bit = 0; bit < 8; bit += 1) {
      crc <<= 1;
      if ((crc & 0x1000000) !== 0) {
        crc ^= 0x1864cfb;
      }
    }
  }
  crc &= 0xffffff;
  return encodeBase64Bytes(new Uint8Array([(crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff]));
}

export function extractSignatureBody(armored: string): string {
  const normalized = armored.replace(/\r\n/g, "\n").trim();
  const lines = normalized.split("\n");
  let bodyLines: string[];
  if (lines[0]?.trim() === "-----BEGIN PGP SIGNATURE-----") {
    if (lines[lines.length - 1]?.trim() !== "-----END PGP SIGNATURE-----") {
      throw formatError("invalid_armored", "Missing END PGP SIGNATURE armor footer.");
    }
    let start = 1;
    // Skip optional RFC 4880 armor header lines up to the blank separator line.
    while (start < lines.length - 1 && lines[start]!.trim() !== "") {
      if (!/^[A-Za-z0-9-]+: /.test(lines[start]!)) {
        // Armor with no blank line between BEGIN and base64 is also accepted by some tools.
        start = 1;
        break;
      }
      start += 1;
    }
    if (lines[start]?.trim() === "") start += 1;
    bodyLines = lines.slice(start, lines.length - 1).map((line) => line.trim());
  } else {
    bodyLines = lines.map((line) => line.trim());
  }

  let expectedCrc: string | undefined;
  const nonEmpty = bodyLines.filter((line) => line.length > 0);
  if (nonEmpty.length === 0) {
    throw formatError("invalid_armored", "PGP signature payload is empty.");
  }
  const last = nonEmpty[nonEmpty.length - 1]!;
  const crcMatch = CRC24_LINE_PATTERN.exec(last);
  if (crcMatch !== null) {
    expectedCrc = crcMatch[1]!;
    nonEmpty.pop();
  }
  const compact = nonEmpty.join("");
  if (compact.length === 0) {
    throw formatError("invalid_armored", "PGP signature payload is empty.");
  }
  const bytes = decodeBase64Bytes(compact);
  if (expectedCrc !== undefined) {
    const actualCrc = crc24Base64(bytes);
    if (actualCrc !== expectedCrc) {
      throw formatError("invalid_armored", "PGP signature CRC24 checksum mismatch.");
    }
  }
  return compact;
}

export function armorSignature(armoredOrBase64: string): string {
  const compact = extractSignatureBody(armoredOrBase64);
  const bytes = decodeBase64Bytes(compact);
  const wrapped: string[] = [];
  for (let i = 0; i < compact.length; i += 64) {
    wrapped.push(compact.slice(i, i + 64));
  }
  return [
    "-----BEGIN PGP SIGNATURE-----",
    "",
    ...wrapped,
    `=${crc24Base64(bytes)}`,
    "-----END PGP SIGNATURE-----",
  ].join("\n");
}

function validateSigner(signer: string): Signer {
  if (!SIGNER_PATTERN.test(signer) || signer.length > 256) {
    throw formatError("invalid_field", `Invalid signer "${signer}".`);
  }
  return signer as Signer;
}

function validateId(value: string, label: string): string {
  if (value.length === 0 || value.length > 512 || FORBIDDEN_ID_CHARS.test(value)) {
    throw formatError("invalid_field", `Invalid ${label}.`);
  }
  return value;
}

function encodeIdSegment(value: string, label: string): string {
  validateId(value, label);
  return value.replace(/%/g, "%25").replace(/\//g, "%2F");
}

function decodePercentUtf8(encoded: string, label: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length;) {
    const ch = encoded[i]!;
    if (ch === "%") {
      const hex = encoded.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
        throw formatError("invalid_field", `Invalid percent escape in ${label}.`);
      }
      bytes.push(Number.parseInt(hex, 16));
      i += 3;
    } else {
      const cp = encoded.codePointAt(i)!;
      for (const b of textEncoder.encode(String.fromCodePoint(cp))) bytes.push(b);
      i += cp > 0xffff ? 2 : 1;
    }
  }
  try {
    return textDecoder.decode(new Uint8Array(bytes));
  } catch {
    throw formatError("invalid_field", `Invalid UTF-8 in ${label}.`);
  }
}

function decodeIdSegment(encoded: string, label: string): string {
  if (encoded.length === 0 || FORBIDDEN_ID_CHARS.test(encoded) || encoded.includes("/")) {
    throw formatError("invalid_field", `Invalid encoded ${label}.`);
  }
  return validateId(decodePercentUtf8(encoded, label), label);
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

function parseIsoDateNanoseconds(value: string): bigint | null {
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

function validateIsoDate(value: string, label: string): string {
  if (parseIsoDateNanoseconds(value) === null) {
    throw formatError("invalid_field", `Invalid ISO timestamp for ${label}.`);
  }
  return value;
}

function validateSha256(value: string, label: string): Sha256Hex {
  if (!SHA256_HEX_PATTERN.test(value)) {
    throw formatError("invalid_field", `Invalid SHA-256 hex for ${label}.`);
  }
  return value as Sha256Hex;
}

function validateKind(value: string): SignedStatementKind {
  if (!SIGNED_STATEMENT_KIND_SET.has(value)) {
    throw formatError("invalid_field", `Invalid statement kind "${value}".`);
  }
  return value as SignedStatementKind;
}

function needsFileNameEncoding(codePoint: number): boolean {
  if (codePoint <= 0x20 || codePoint === 0x7f) return true;
  if (codePoint >= 0x80 && codePoint <= 0x9f) return true;
  if (codePoint === 0x2028 || codePoint === 0x2029) return true;
  return (
    codePoint === 0x25 ||
    codePoint === 0x22 ||
    codePoint === 0x27 ||
    codePoint === 0x3c ||
    codePoint === 0x3e ||
    codePoint === 0x5c ||
    codePoint === 0x2c ||
    codePoint === 0x3b
  );
}

function encodeFileName(name: string): string {
  if (name.trim().length === 0 || name.length > 512) {
    throw formatError("invalid_field", "File name must be 1 to 512 non-blank characters.");
  }
  let out = "";
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (needsFileNameEncoding(cp)) {
      for (const byte of textEncoder.encode(ch)) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function decodeFileName(encoded: string): string {
  if (encoded.length === 0) {
    throw formatError("invalid_field", "Encoded file name is empty.");
  }
  for (const ch of encoded) {
    const cp = ch.codePointAt(0)!;
    if (cp !== 0x25 && needsFileNameEncoding(cp)) {
      throw formatError("invalid_field", "Unencoded unsafe character in file name.");
    }
  }
  const decoded = decodePercentUtf8(encoded, "file name");
  if (decoded.trim().length === 0 || decoded.length > 512) {
    throw formatError("invalid_field", "Decoded file name out of bounds.");
  }
  return decoded;
}

function validateStatement(statement: SignedStatement): void {
  if (statement.version !== 1) {
    throw formatError("invalid_field", "Unsupported statement version.");
  }
  validateKind(statement.kind);
  if (statement.signers.length === 0 || statement.signers.length > 16) {
    throw formatError("invalid_field", "Statement must have 1 to 16 signers.");
  }
  for (const signer of statement.signers) {
    validateSigner(signer);
  }
  validateId(statement.to.environmentId, "to.environmentId");
  validateId(statement.to.threadId, "to.threadId");
  validateId(statement.id, "id");
  validateIsoDate(statement.date, "date");
  if (statement.sent !== undefined) {
    validateIsoDate(statement.sent, "sent");
  }
  if (statement.overrides !== undefined) {
    validateId(statement.overrides.environmentId, "overrides.environmentId");
    validateId(statement.overrides.threadId, "overrides.threadId");
    validateId(statement.overrides.messageId, "overrides.messageId");
  }
  if (statement.answers !== undefined) {
    if (statement.answers.length > 64) {
      throw formatError("invalid_field", "Too many answers in statement.");
    }
    for (const answer of statement.answers) {
      validateId(answer.id, "answers[].id");
      if (answer.sha256 !== undefined) {
        validateSha256(answer.sha256, "answers[].sha256");
      }
    }
  }
  if (statement.files.length > 200) {
    throw formatError("invalid_field", "Too many files in statement.");
  }
  for (const file of statement.files) {
    validateSha256(file.sha256, "files[].sha256");
    encodeFileName(file.name);
  }
  if (statement.contextSha256 !== undefined) {
    validateSha256(statement.contextSha256, "contextSha256");
  }
}

function buildStatementHeaderLines(statement: SignedStatement): ReadonlyArray<string> {
  validateStatement(statement);
  const lines: string[] = [
    `T3-Signed: 1 ${statement.kind}`,
    ...statement.signers.map((signer) => `Signer: ${signer}`),
    `To: t3-thread://v2/${encodeIdSegment(statement.to.environmentId, "to.environmentId")}/${encodeIdSegment(statement.to.threadId, "to.threadId")}`,
    `Id: ${encodeIdSegment(statement.id, "id")}`,
    `Date: ${statement.date}`,
  ];
  if (statement.sent !== undefined) {
    lines.push(`Sent: ${statement.sent}`);
  }
  if (statement.overrides !== undefined) {
    lines.push(
      `Overrides: t3-thread://v2/${encodeIdSegment(statement.overrides.environmentId, "overrides.environmentId")}/${encodeIdSegment(statement.overrides.threadId, "overrides.threadId")}/${encodeIdSegment(statement.overrides.messageId, "overrides.messageId")}`,
    );
  }
  for (const answer of statement.answers ?? []) {
    const encodedId = encodeIdSegment(answer.id, "answers[].id");
    lines.push(
      answer.sha256 !== undefined
        ? `Answers: ${encodedId} sha256:${answer.sha256}`
        : `Answers: ${encodedId}`,
    );
  }
  for (const file of statement.files) {
    lines.push(`File: sha256:${file.sha256} ${encodeFileName(file.name)}`);
  }
  if (statement.contextSha256 !== undefined) {
    lines.push(`Context: sha256:${statement.contextSha256}`);
  }
  return lines;
}

export function buildSignedText(statement: SignedStatement, text: string): string {
  const header = buildStatementHeaderLines(statement).join("\n");
  return `${header}\n\n${text}`;
}

/**
 * Canonical RFC 4880 Section 7.1 cleartext bytes hashed by OpenPGP (0x01 canonical text signature):
 * strips trailing spaces, tabs, and CR per line, normalizes line endings to CRLF, omits final CRLF.
 */
export function buildSignedBytes(statement: SignedStatement, text: string): Uint8Array {
  const canonical = buildSignedText(statement, text)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+$/, ""))
    .join("\r\n");
  return textEncoder.encode(canonical);
}

function dashEscapeLine(line: string): string {
  return line.startsWith("-") ? `- ${line}` : line;
}

function unDashEscapeLine(line: string): string {
  return line.startsWith("- ") ? line.slice(2) : line;
}

function escapeSigBodyLine(line: string): string {
  return SIG_BODY_ESCAPE_PATTERN.test(line) ? `\\${line}` : line;
}

function unescapeSigBodyLine(line: string): string {
  return SIG_BODY_UNESCAPE_PATTERN.test(line) ? line.slice(1) : line;
}

function renderPgpBlock(input: SignedMessageRenderInput): string {
  const headerLines = buildStatementHeaderLines(input.statement).map(dashEscapeLine);
  const bodyLines = input.text.split("\n").map(dashEscapeLine);
  for (const line of [...headerLines, ...bodyLines]) {
    if (textEncoder.encode(line).length > PGP_MAX_LINE_BYTES) {
      throw formatError(
        "line_too_long",
        `PGP clearsigned lines cannot exceed ${PGP_MAX_LINE_BYTES} UTF-8 bytes.`,
      );
    }
  }
  const armor = armorSignature(input.armored);
  return [
    "-----BEGIN PGP SIGNED MESSAGE-----",
    "Hash: SHA512",
    "",
    ...headerLines,
    "",
    ...bodyLines,
    armor,
  ].join("\n");
}

function renderSigBlock(input: SignedMessageRenderInput): string {
  validateStatement(input.statement);
  const { statement } = input;
  const sigBody = extractSignatureBody(input.armored);
  const pgpAttrs: string[] = [
    `to="${encodeIdSegment(statement.to.environmentId, "to.environmentId")}/${encodeIdSegment(statement.to.threadId, "to.threadId")}"`,
    `id="${encodeIdSegment(statement.id, "id")}"`,
  ];
  if (statement.kind !== "message") {
    pgpAttrs.push(`kind="${statement.kind}"`);
  }
  if (statement.sent !== undefined) {
    pgpAttrs.push(`sent="${statement.sent}"`);
  }
  if (statement.overrides !== undefined) {
    pgpAttrs.push(
      `over="${encodeIdSegment(statement.overrides.environmentId, "overrides.environmentId")}/${encodeIdSegment(statement.overrides.threadId, "overrides.threadId")}/${encodeIdSegment(statement.overrides.messageId, "overrides.messageId")}"`,
    );
  }
  if (statement.answers !== undefined && statement.answers.length > 0) {
    const encodedAnswers = statement.answers.map((answer) => {
      const id = encodeIdSegment(answer.id, "answers[].id");
      return answer.sha256 !== undefined ? `${id} sha256:${answer.sha256}` : id;
    });
    pgpAttrs.push(`re="${encodedAnswers.join(",")}"`);
  }
  if (statement.files.length > 0) {
    const encodedFiles = statement.files.map(
      (file) => `sha256:${file.sha256} ${encodeFileName(file.name)}`,
    );
    pgpAttrs.push(`files="${encodedFiles.join(",")}"`);
  }
  if (statement.contextSha256 !== undefined) {
    pgpAttrs.push(`ctx="sha256:${statement.contextSha256}"`);
  }

  const openTag = `<sig by="${statement.signers.join(" ")}" at="${statement.date}">`;
  const pgpLine = `<pgp ${pgpAttrs.join(" ")}>${sigBody}</pgp>`;
  if (input.text.length === 0) {
    return `${openTag}\n${pgpLine}\n</sig>`;
  }
  const escapedBody = input.text.split("\n").map(escapeSigBodyLine).join("\n");
  return `${openTag}\n${escapedBody}\n${pgpLine}\n</sig>`;
}

interface TextLine {
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly content: string;
  readonly lineBreak: "\r\n" | "\n" | "";
}

function splitLinesWithOffsets(text: string): ReadonlyArray<TextLine> {
  const lines: TextLine[] = [];
  let cursor = 0;
  while (cursor <= text.length) {
    const lf = text.indexOf("\n", cursor);
    if (lf === -1) {
      lines.push({
        rawStart: cursor,
        rawEnd: text.length,
        content: text.slice(cursor),
        lineBreak: "",
      });
      break;
    }
    const isCrlf = lf > cursor && text.charCodeAt(lf - 1) === 0x0d;
    const contentEnd = isCrlf ? lf - 1 : lf;
    lines.push({
      rawStart: cursor,
      rawEnd: contentEnd,
      content: text.slice(cursor, contentEnd),
      lineBreak: isCrlf ? "\r\n" : "\n",
    });
    cursor = lf + 1;
    if (cursor === text.length) {
      lines.push({
        rawStart: cursor,
        rawEnd: cursor,
        content: "",
        lineBreak: "",
      });
      break;
    }
  }
  return lines;
}

function stripQuotePrefix(content: string, prefix: string): string | null {
  if (prefix.length === 0) return content;
  if (content.startsWith(prefix)) return content.slice(prefix.length);
  const trimmedPrefix = prefix.trimEnd();
  if (content === trimmedPrefix) return "";
  return null;
}

function parseAttributes(
  raw: string,
  allowedKeys: ReadonlySet<string>,
): ReadonlyMap<string, string> | null {
  const attrs = new Map<string, string>();
  let cursor = 0;
  while (cursor < raw.length) {
    while (cursor < raw.length && (raw[cursor] === " " || raw[cursor] === "\t")) cursor += 1;
    if (cursor >= raw.length) break;
    const eq = raw.indexOf("=", cursor);
    if (eq === -1) return null;
    const key = raw.slice(cursor, eq);
    if (!allowedKeys.has(key) || attrs.has(key)) return null;
    if (raw[eq + 1] !== '"') return null;
    const close = raw.indexOf('"', eq + 2);
    if (close === -1) return null;
    const value = raw.slice(eq + 2, close);
    if (/[<>]/.test(value)) return null;
    attrs.set(key, value);
    cursor = close + 1;
    if (cursor < raw.length && raw[cursor] !== " " && raw[cursor] !== "\t") return null;
  }
  return attrs;
}

const SIG_OPEN_ATTRS: ReadonlySet<string> = new Set(["by", "at"]);
const PGP_TAG_ATTRS: ReadonlySet<string> = new Set([
  "to",
  "id",
  "kind",
  "sent",
  "over",
  "re",
  "files",
  "ctx",
]);

function parseHeaderLinesToStatement(headerLines: ReadonlyArray<string>): SignedStatement | null {
  if (headerLines.length === 0) return null;
  const firstMatch = /^T3-Signed: 1 ([a-z-]+)$/.exec(headerLines[0]!);
  if (firstMatch === null) return null;
  let kind: SignedStatementKind;
  try {
    kind = validateKind(firstMatch[1]!);
  } catch {
    return null;
  }

  const signers: Signer[] = [];
  let to: { environmentId: EnvironmentId; threadId: ThreadId } | undefined;
  let id: MessageId | undefined;
  let date: string | undefined;
  let sent: string | undefined;
  let overrides:
    | { environmentId: EnvironmentId; threadId: ThreadId; messageId: MessageId }
    | undefined;
  const answers: SignedAnswerRef[] = [];
  const files: SignedFileRef[] = [];
  let contextSha256: Sha256Hex | undefined;

  try {
    for (let i = 1; i < headerLines.length; i += 1) {
      const line = headerLines[i]!;
      const colon = line.indexOf(": ");
      if (colon === -1) return null;
      const key = line.slice(0, colon);
      const value = line.slice(colon + 2);
      switch (key) {
        case "Signer":
          signers.push(validateSigner(value));
          break;
        case "To": {
          if (to !== undefined) return null;
          if (!value.startsWith("t3-thread://v2/")) return null;
          const parts = value.slice("t3-thread://v2/".length).split("/");
          if (parts.length !== 2) return null;
          to = {
            environmentId: EnvironmentId.make(decodeIdSegment(parts[0]!, "to.environmentId")),
            threadId: ThreadId.make(decodeIdSegment(parts[1]!, "to.threadId")),
          };
          break;
        }
        case "Id":
          if (id !== undefined) return null;
          id = MessageId.make(decodeIdSegment(value, "id"));
          break;
        case "Date":
          if (date !== undefined) return null;
          date = validateIsoDate(value, "date");
          break;
        case "Sent":
          if (sent !== undefined) return null;
          sent = validateIsoDate(value, "sent");
          break;
        case "Overrides": {
          if (overrides !== undefined) return null;
          if (!value.startsWith("t3-thread://v2/")) return null;
          const parts = value.slice("t3-thread://v2/".length).split("/");
          if (parts.length !== 3) return null;
          overrides = {
            environmentId: EnvironmentId.make(
              decodeIdSegment(parts[0]!, "overrides.environmentId"),
            ),
            threadId: ThreadId.make(decodeIdSegment(parts[1]!, "overrides.threadId")),
            messageId: MessageId.make(decodeIdSegment(parts[2]!, "overrides.messageId")),
          };
          break;
        }
        case "Answers": {
          const parts = value.split(" ");
          if (parts.length === 1) {
            answers.push({ id: decodeIdSegment(parts[0]!, "answers[].id") });
          } else if (parts.length === 2 && parts[1]!.startsWith("sha256:")) {
            answers.push({
              id: decodeIdSegment(parts[0]!, "answers[].id"),
              sha256: validateSha256(parts[1]!.slice("sha256:".length), "answers[].sha256"),
            });
          } else {
            return null;
          }
          break;
        }
        case "File": {
          const space = value.indexOf(" ");
          if (space === -1 || !value.startsWith("sha256:")) return null;
          const sha256 = validateSha256(value.slice("sha256:".length, space), "files[].sha256");
          const name = decodeFileName(value.slice(space + 1));
          files.push({ sha256, name });
          break;
        }
        case "Context":
          if (contextSha256 !== undefined || !value.startsWith("sha256:")) return null;
          contextSha256 = validateSha256(value.slice("sha256:".length), "contextSha256");
          break;
        default:
          return null;
      }
    }
  } catch {
    return null;
  }

  if (signers.length === 0 || to === undefined || id === undefined || date === undefined) {
    return null;
  }

  const statement: SignedStatement = {
    version: 1,
    signers,
    to,
    id,
    date,
    kind,
    ...(answers.length > 0 ? { answers } : {}),
    ...(overrides !== undefined ? { overrides } : {}),
    ...(sent !== undefined ? { sent } : {}),
    files,
    ...(contextSha256 !== undefined ? { contextSha256 } : {}),
  };
  try {
    validateStatement(statement);
  } catch {
    return null;
  }
  return statement;
}

function reconstructBody(
  bodyEntries: ReadonlyArray<{ readonly line: string; readonly lineBreak: "\r\n" | "\n" | "" }>,
  blockUsesCrlf: boolean,
): string {
  if (bodyEntries.length === 0) return "";
  let out = "";
  for (let i = 0; i < bodyEntries.length; i += 1) {
    const entry = bodyEntries[i]!;
    out += entry.line;
    if (i < bodyEntries.length - 1) {
      out += blockUsesCrlf ? "\n" : entry.lineBreak || "\n";
    }
  }
  return out;
}

function tryParseSigBlock(
  lines: ReadonlyArray<TextLine>,
  startIndex: number,
  prefix: string,
  rest: string,
): { readonly block: FoundSignedBlock; readonly nextIndex: number } | null {
  const openTrimmed = rest.trimEnd();
  if (!openTrimmed.startsWith("<sig ") || !openTrimmed.endsWith(">")) return null;
  const openAttrs = parseAttributes(openTrimmed.slice("<sig ".length, -1), SIG_OPEN_ATTRS);
  if (openAttrs === null) return null;
  const byRaw = openAttrs.get("by");
  const atRaw = openAttrs.get("at");
  if (byRaw === undefined || atRaw === undefined) return null;

  const signers: Signer[] = [];
  let date: string;
  try {
    for (const part of byRaw.split(" ")) {
      signers.push(validateSigner(part));
    }
    date = validateIsoDate(atRaw, "at");
  } catch {
    return null;
  }

  const blockUsesCrlf = lines[startIndex]!.lineBreak === "\r\n";
  const bodyEntries: Array<{ readonly line: string; readonly lineBreak: "\r\n" | "\n" | "" }> = [];

  for (let j = startIndex + 1; j < lines.length; j += 1) {
    const stripped = stripQuotePrefix(lines[j]!.content, prefix);
    if (stripped === null) return null;
    if (stripped.startsWith("<pgp ")) {
      const pgpChunks: string[] = [stripped];
      let pgpEndLine = j;
      while (!pgpChunks[pgpChunks.length - 1]!.trimEnd().endsWith("</pgp>")) {
        pgpEndLine += 1;
        if (pgpEndLine >= lines.length) return null;
        const cont = stripQuotePrefix(lines[pgpEndLine]!.content, prefix);
        if (cont === null) return null;
        pgpChunks.push(cont);
      }
      const closeSigLine = pgpEndLine + 1;
      if (closeSigLine >= lines.length) return null;
      const closeStripped = stripQuotePrefix(lines[closeSigLine]!.content, prefix);
      if (closeStripped === null || closeStripped.trimEnd() !== "</sig>") return null;

      const joinedPgp = pgpChunks.join("\n");
      const gt = joinedPgp.indexOf(">");
      if (gt === -1) return null;
      const pgpAttrsRaw = joinedPgp.slice("<pgp ".length, gt).replace(/[\r\n]+/g, " ");
      const pgpAttrs = parseAttributes(pgpAttrsRaw, PGP_TAG_ATTRS);
      if (pgpAttrs === null) return null;

      const closePgpIndex = joinedPgp.lastIndexOf("</pgp>");
      if (closePgpIndex === -1 || closePgpIndex <= gt) return null;
      const rawSigBody = joinedPgp.slice(gt + 1, closePgpIndex).replace(/\s+/g, "");

      const toRaw = pgpAttrs.get("to");
      const idRaw = pgpAttrs.get("id");
      if (toRaw === undefined || idRaw === undefined) return null;

      let statement: SignedStatement;
      let armored: string;
      try {
        const toParts = toRaw.split("/");
        if (toParts.length !== 2) return null;
        const to = {
          environmentId: EnvironmentId.make(decodeIdSegment(toParts[0]!, "to.environmentId")),
          threadId: ThreadId.make(decodeIdSegment(toParts[1]!, "to.threadId")),
        };
        const id = MessageId.make(decodeIdSegment(idRaw, "id"));
        const kind = pgpAttrs.has("kind") ? validateKind(pgpAttrs.get("kind")!) : "message";
        const sent = pgpAttrs.has("sent")
          ? validateIsoDate(pgpAttrs.get("sent")!, "sent")
          : undefined;

        let overrides:
          | { environmentId: EnvironmentId; threadId: ThreadId; messageId: MessageId }
          | undefined;
        if (pgpAttrs.has("over")) {
          const overParts = pgpAttrs.get("over")!.split("/");
          if (overParts.length !== 3) return null;
          overrides = {
            environmentId: EnvironmentId.make(
              decodeIdSegment(overParts[0]!, "overrides.environmentId"),
            ),
            threadId: ThreadId.make(decodeIdSegment(overParts[1]!, "overrides.threadId")),
            messageId: MessageId.make(decodeIdSegment(overParts[2]!, "overrides.messageId")),
          };
        }

        const answers: SignedAnswerRef[] = [];
        if (pgpAttrs.has("re")) {
          for (const item of pgpAttrs.get("re")!.split(",")) {
            const parts = item.split(" ");
            if (parts.length === 1) {
              answers.push({ id: decodeIdSegment(parts[0]!, "answers[].id") });
            } else if (parts.length === 2 && parts[1]!.startsWith("sha256:")) {
              answers.push({
                id: decodeIdSegment(parts[0]!, "answers[].id"),
                sha256: validateSha256(parts[1]!.slice("sha256:".length), "answers[].sha256"),
              });
            } else {
              return null;
            }
          }
        }

        const files: SignedFileRef[] = [];
        if (pgpAttrs.has("files")) {
          for (const item of pgpAttrs.get("files")!.split(",")) {
            const space = item.indexOf(" ");
            if (space === -1 || !item.startsWith("sha256:")) return null;
            const sha256 = validateSha256(item.slice("sha256:".length, space), "files[].sha256");
            const name = decodeFileName(item.slice(space + 1));
            files.push({ sha256, name });
          }
        }

        let contextSha256: Sha256Hex | undefined;
        if (pgpAttrs.has("ctx")) {
          const ctxRaw = pgpAttrs.get("ctx")!;
          if (!ctxRaw.startsWith("sha256:")) return null;
          contextSha256 = validateSha256(ctxRaw.slice("sha256:".length), "contextSha256");
        }

        statement = {
          version: 1,
          signers,
          to,
          id,
          date,
          kind,
          ...(answers.length > 0 ? { answers } : {}),
          ...(overrides !== undefined ? { overrides } : {}),
          ...(sent !== undefined ? { sent } : {}),
          files,
          ...(contextSha256 !== undefined ? { contextSha256 } : {}),
        };
        validateStatement(statement);
        armored = armorSignature(rawSigBody);
      } catch {
        return null;
      }

      const words = reconstructBody(bodyEntries, blockUsesCrlf);
      const endOffset = lines[closeSigLine]!.rawEnd;
      return {
        block: {
          format: "sig",
          start: lines[startIndex]!.rawStart,
          end: endOffset,
          statement,
          words,
          armored,
        },
        nextIndex: closeSigLine,
      };
    }

    if (stripped.trimEnd() === "</sig>" || stripped.startsWith("<sig ")) {
      return null;
    }

    bodyEntries.push({
      line: unescapeSigBodyLine(stripped),
      lineBreak: lines[j]!.lineBreak,
    });
  }

  return null;
}

function tryParsePgpBlock(
  lines: ReadonlyArray<TextLine>,
  startIndex: number,
  prefix: string,
  rest: string,
): { readonly block: FoundSignedBlock; readonly nextIndex: number } | null {
  if (rest.trimEnd() !== "-----BEGIN PGP SIGNED MESSAGE-----") return null;
  const blockUsesCrlf = lines[startIndex]!.lineBreak === "\r\n";

  let cursor = startIndex + 1;
  while (cursor < lines.length) {
    const stripped = stripQuotePrefix(lines[cursor]!.content, prefix);
    if (stripped === null) return null;
    if (stripped.trim() === "") {
      cursor += 1;
      break;
    }
    if (!/^[A-Za-z0-9-]+: /.test(stripped)) return null;
    cursor += 1;
  }

  const cleartextEntries: Array<{ readonly line: string; readonly lineBreak: "\r\n" | "\n" | "" }> =
    [];
  let sigStartLine = -1;
  while (cursor < lines.length) {
    const stripped = stripQuotePrefix(lines[cursor]!.content, prefix);
    if (stripped === null) return null;
    if (stripped.trimEnd() === "-----BEGIN PGP SIGNATURE-----") {
      sigStartLine = cursor;
      break;
    }
    cleartextEntries.push({
      line: unDashEscapeLine(stripped),
      lineBreak: lines[cursor]!.lineBreak,
    });
    cursor += 1;
  }
  if (sigStartLine === -1) return null;

  const sigArmorLines: string[] = ["-----BEGIN PGP SIGNATURE-----"];
  let sigEndLine = -1;
  for (let k = sigStartLine + 1; k < lines.length; k += 1) {
    const stripped = stripQuotePrefix(lines[k]!.content, prefix);
    if (stripped === null) return null;
    sigArmorLines.push(stripped.trimEnd());
    if (stripped.trimEnd() === "-----END PGP SIGNATURE-----") {
      sigEndLine = k;
      break;
    }
  }
  if (sigEndLine === -1) return null;

  const blankIndex = cleartextEntries.findIndex((entry) => entry.line === "");
  if (blankIndex <= 0) return null;
  const headerLines = cleartextEntries.slice(0, blankIndex).map((entry) => entry.line);
  const statement = parseHeaderLinesToStatement(headerLines);
  if (statement === null) return null;

  let armored: string;
  try {
    armored = armorSignature(sigArmorLines.join("\n"));
  } catch {
    return null;
  }

  const bodyEntries = cleartextEntries.slice(blankIndex + 1);
  const words = reconstructBody(bodyEntries, blockUsesCrlf);
  return {
    block: {
      format: "gpg",
      start: lines[startIndex]!.rawStart,
      end: lines[sigEndLine]!.rawEnd,
      statement,
      words,
      armored,
    },
    nextIndex: sigEndLine,
  };
}

function findSignedBlocks(text: string): ReadonlyArray<FoundSignedBlock> {
  if (!text.includes("<sig ") && !text.includes("-----BEGIN PGP SIGNED MESSAGE-----")) {
    return [];
  }
  const lines = splitLinesWithOffsets(text);
  const found: FoundSignedBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prefixMatch = /^(?:[ \t]*>[ \t]?)*[ \t]*/.exec(line.content);
    const prefix = prefixMatch ? prefixMatch[0] : "";
    const rest = line.content.slice(prefix.length);

    if (rest.startsWith("<sig ")) {
      const parsed = tryParseSigBlock(lines, i, prefix, rest);
      if (parsed !== null) {
        found.push(parsed.block);
        i = parsed.nextIndex;
      }
      continue;
    }
    if (rest.startsWith("-----BEGIN PGP SIGNED MESSAGE-----")) {
      const parsed = tryParsePgpBlock(lines, i, prefix, rest);
      if (parsed !== null) {
        found.push(parsed.block);
        i = parsed.nextIndex;
      }
    }
  }
  return found;
}

export interface RosterEntrySignable {
  readonly kind: RosterEntryKind;
  readonly person: string;
  readonly github: ReadonlyArray<string>;
  readonly role: RosterRole;
  readonly publicKey: string;
  readonly signedBy: string;
  readonly createdAt: string;
}

const ROSTER_KINDS: ReadonlySet<string> = new Set(["key-add", "key-remove"]);
const ROSTER_ROLES: ReadonlySet<string> = new Set(["person", "agent", "swarm"]);

function validateRosterEntrySignable(entry: RosterEntrySignable): void {
  if (!ROSTER_KINDS.has(entry.kind)) {
    throw formatError("invalid_field", `Invalid roster entry kind "${entry.kind}".`);
  }
  if (entry.person.trim().length === 0 || entry.person.length > 200) {
    throw formatError("invalid_field", "Roster entry person must be 1 to 200 chars.");
  }
  if (entry.github.length > 20) {
    throw formatError("invalid_field", "Too many GitHub logins in roster entry.");
  }
  for (const login of entry.github) {
    validateId(login, "roster.github[]");
  }
  if (!ROSTER_ROLES.has(entry.role)) {
    throw formatError("invalid_field", `Invalid roster role "${entry.role}".`);
  }
  validateId(entry.signedBy, "roster.signedBy");
  validateIsoDate(entry.createdAt, "roster.createdAt");
  if (entry.publicKey.trim().length === 0) {
    throw formatError("invalid_field", "Roster entry publicKey is empty.");
  }
}

/**
 * Canonical signed text for a roster entry (`T3-Roster: 1 <kind>`). Domain-separated from message
 * statements (`T3-Signed: 1 <kind>`) so neither signature can pass for the other.
 */
export function buildRosterEntrySignedText(entry: RosterEntrySignable): string {
  validateRosterEntrySignable(entry);
  const headerLines = [
    `T3-Roster: 1 ${entry.kind}`,
    `Person: ${encodeFileName(entry.person)}`,
    ...entry.github.map((login) => `GitHub: ${encodeIdSegment(login, "roster.github[]")}`),
    `Role: ${entry.role}`,
    `Signed-By: ${encodeIdSegment(entry.signedBy, "roster.signedBy")}`,
    `Date: ${entry.createdAt}`,
  ];
  const normalizedKey = entry.publicKey.replace(/\r\n/g, "\n").trim();
  return `${headerLines.join("\n")}\n\n${normalizedKey}`;
}

export function buildRosterEntrySignedBytes(entry: RosterEntrySignable): Uint8Array {
  const canonical = buildRosterEntrySignedText(entry)
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+$/, ""))
    .join("\r\n");
  return textEncoder.encode(canonical);
}

export function parseRosterEntrySignedText(text: string): RosterEntrySignable | null {
  const normalized = text.replace(/\r\n/g, "\n");
  const split = normalized.indexOf("\n\n");
  if (split === -1) return null;
  const headerLines = normalized.slice(0, split).split("\n");
  const publicKey = normalized.slice(split + 2).trim();
  if (headerLines.length === 0 || publicKey.length === 0) return null;

  const firstMatch = /^T3-Roster: 1 (key-add|key-remove)$/.exec(headerLines[0]!);
  if (firstMatch === null) return null;
  const kind = firstMatch[1] as RosterEntryKind;

  let person: string | undefined;
  const github: string[] = [];
  let role: RosterRole | undefined;
  let signedBy: string | undefined;
  let createdAt: string | undefined;

  try {
    for (let i = 1; i < headerLines.length; i += 1) {
      const line = headerLines[i]!;
      const colon = line.indexOf(": ");
      if (colon === -1) return null;
      const key = line.slice(0, colon);
      const value = line.slice(colon + 2);
      switch (key) {
        case "Person":
          if (person !== undefined) return null;
          person = decodeFileName(value);
          break;
        case "GitHub":
          github.push(decodeIdSegment(value, "roster.github[]"));
          break;
        case "Role":
          if (role !== undefined || !ROSTER_ROLES.has(value)) return null;
          role = value as RosterRole;
          break;
        case "Signed-By":
          if (signedBy !== undefined) return null;
          signedBy = decodeIdSegment(value, "roster.signedBy");
          break;
        case "Date":
          if (createdAt !== undefined) return null;
          createdAt = validateIsoDate(value, "roster.createdAt");
          break;
        default:
          return null;
      }
    }
  } catch {
    return null;
  }

  if (
    person === undefined ||
    role === undefined ||
    signedBy === undefined ||
    createdAt === undefined
  ) {
    return null;
  }

  const parsed: RosterEntrySignable = {
    kind,
    person,
    github,
    role,
    publicKey,
    signedBy,
    createdAt,
  };
  try {
    validateRosterEntrySignable(parsed);
  } catch {
    return null;
  }
  return parsed;
}

/**
 * Ordering rule for roster log replay: entries are ordered by their signed `createdAt` instant
 * (UTC epoch nanoseconds). For the same instant, `key-remove` orders after `key-add` so a
 * contemporaneous add cannot resurrect a removed key.
 */
export function compareRosterEntryOrder(
  left: { readonly createdAt: string; readonly kind: RosterEntryKind },
  right: { readonly createdAt: string; readonly kind: RosterEntryKind },
): number {
  const leftNs = parseIsoDateNanoseconds(left.createdAt);
  const rightNs = parseIsoDateNanoseconds(right.createdAt);
  if (leftNs === null || rightNs === null) {
    throw formatError("invalid_field", "Invalid ISO timestamp in compareRosterEntryOrder.");
  }
  if (leftNs !== rightNs) return leftNs < rightNs ? -1 : 1;
  if (left.kind === right.kind) return 0;
  return left.kind === "key-add" ? -1 : 1;
}

export const signedBlock = {
  render(message: SignedMessageRenderInput, format: "sig" | "gpg"): string {
    return format === "sig" ? renderSigBlock(message) : renderPgpBlock(message);
  },
  find(text: string): ReadonlyArray<FoundSignedBlock> {
    return findSignedBlocks(text);
  },
  parse(block: string): FoundSignedBlock | null {
    const trimmed = block.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
    const matches = findSignedBlocks(trimmed);
    if (matches.length !== 1) return null;
    const [match] = matches;
    if (match === undefined || match.start !== 0 || match.end !== trimmed.length) return null;
    return match;
  },
} as const;
