// oxlint-disable-next-line effecttsgo/node-builtin-import -- Web Push requires P-256 ECDH, HKDF-SHA256, AES-128-GCM, and ES256 signing outside Effect crypto APIs.
import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";

import type { MailNotice } from "./MailPush.ts";

const PUSH_MAX_TITLE_CHARS = 180;
const PUSH_MAX_BODY_CHARS = 500;
const AES128GCM_RECORD_SIZE = 4096;
const AES128GCM_HEADER_BYTES = 86;
const AES128GCM_TAG_BYTES = 16;
const AES128GCM_MAX_PLAINTEXT_BYTES =
  AES128GCM_RECORD_SIZE - AES128GCM_HEADER_BYTES - AES128GCM_TAG_BYTES - 1;
const VAPID_DEFAULT_EXPIRATION_SECONDS = 12 * 60 * 60;
const P256_UNCOMPRESSED_KEY_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "ascii");

const VAPID_SUBJECT = "https://t3.codes";

const VapidPrivateKeyJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.NonEmptyString,
  y: Schema.NonEmptyString,
  d: Schema.NonEmptyString,
});

export const VapidKeyPair = Schema.Struct({
  publicKey: Schema.NonEmptyString,
  privateKeyJwk: VapidPrivateKeyJwk,
});
export type VapidKeyPair = typeof VapidKeyPair.Type;

export const VapidKeyPairJson = Schema.fromJsonString(VapidKeyPair);

function decodeBase64UrlStrict(value: string): Uint8Array | null {
  if (value.length === 0 || value.length % 4 === 1 || !BASE64URL_PATTERN.test(value)) {
    return null;
  }
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) {
    return null;
  }
  return new Uint8Array(bytes);
}

function isValidP256PublicKey(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== P256_UNCOMPRESSED_KEY_BYTES || bytes[0] !== 0x04) {
    return false;
  }
  try {
    NodeCrypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: Buffer.from(bytes.subarray(1, 33)).toString("base64url"),
        y: Buffer.from(bytes.subarray(33, 65)).toString("base64url"),
      },
      format: "jwk",
    });
    return true;
  } catch {
    return false;
  }
}

export function decodeSubscriptionKeys(input: {
  readonly p256dh: string;
  readonly auth: string;
}): { readonly p256dh: Uint8Array; readonly auth: Uint8Array } | null {
  const p256dh = decodeBase64UrlStrict(input.p256dh);
  const auth = decodeBase64UrlStrict(input.auth);
  if (p256dh === null || auth === null) return null;
  if (!isValidP256PublicKey(p256dh) || auth.byteLength !== AUTH_SECRET_BYTES) {
    return null;
  }
  return { p256dh, auth };
}

export function generateVapidKeyPair(): VapidKeyPair {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  if (
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    typeof jwk.d !== "string"
  ) {
    throw new Error("Generated VAPID key pair has unexpected JWK shape.");
  }
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const publicKey = Buffer.concat([Buffer.from([0x04]), x, y]).toString("base64url");
  return {
    publicKey,
    privateKeyJwk: {
      kty: "EC",
      crv: "P-256",
      x: jwk.x,
      y: jwk.y,
      d: jwk.d,
    },
  };
}

export function signVapidAuthorization(input: {
  readonly audience: string;
  readonly subject?: string;
  readonly keyPair: VapidKeyPair;
  readonly nowSeconds: number;
  readonly expirationSeconds?: number;
}): string {
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({
      aud: input.audience,
      exp: input.nowSeconds + (input.expirationSeconds ?? VAPID_DEFAULT_EXPIRATION_SECONDS),
      sub: input.subject ?? VAPID_SUBJECT,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const privateKey = NodeCrypto.createPrivateKey({
    key: input.keyPair.privateKeyJwk,
    format: "jwk",
  });
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${signature.toString("base64url")}, k=${input.keyPair.publicKey}`;
}

export function verifyVapidAuthorization(authorization: string): {
  readonly publicKey: string;
  readonly audience: string;
  readonly subject: string;
  readonly expiresAt: number;
} | null {
  const match =
    /^vapid\s+t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+),\s*k=([A-Za-z0-9_-]+)$/.exec(
      authorization.trim(),
    );
  if (match === null) return null;
  const [, rawHeader, rawPayload, rawSignature, publicKey] = match;
  if (
    rawHeader === undefined ||
    rawPayload === undefined ||
    rawSignature === undefined ||
    publicKey === undefined
  ) {
    return null;
  }
  const publicKeyBytes = decodeBase64UrlStrict(publicKey);
  const signatureBytes = decodeBase64UrlStrict(rawSignature);
  if (
    publicKeyBytes === null ||
    signatureBytes === null ||
    !isValidP256PublicKey(publicKeyBytes) ||
    signatureBytes.byteLength !== 64
  ) {
    return null;
  }
  const keyObject = NodeCrypto.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(publicKeyBytes.subarray(1, 33)).toString("base64url"),
      y: Buffer.from(publicKeyBytes.subarray(33, 65)).toString("base64url"),
    },
    format: "jwk",
  });
  const valid = NodeCrypto.verify(
    "sha256",
    Buffer.from(`${rawHeader}.${rawPayload}`, "ascii"),
    { key: keyObject, dsaEncoding: "ieee-p1363" },
    signatureBytes,
  );
  if (!valid) return null;
  const headerBytes = decodeBase64UrlStrict(rawHeader);
  const payloadBytes = decodeBase64UrlStrict(rawPayload);
  if (headerBytes === null || payloadBytes === null) return null;
  try {
    const header = JSON.parse(Buffer.from(headerBytes).toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(payloadBytes).toString("utf8")) as Record<
      string,
      unknown
    >;
    if (header.alg !== "ES256" || header.typ !== "JWT") return null;
    if (
      typeof payload.aud !== "string" ||
      typeof payload.sub !== "string" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    return {
      publicKey,
      audience: payload.aud,
      subject: payload.sub,
      expiresAt: payload.exp,
    };
  } catch {
    return null;
  }
}

export function encryptWebPushPayload(input: {
  readonly plaintext: Uint8Array;
  readonly userPublicKey: Uint8Array;
  readonly authSecret: Uint8Array;
  readonly salt?: Uint8Array;
  readonly localPrivateKey?: Uint8Array;
  readonly recordSize?: number;
}): Uint8Array {
  const recordSize = input.recordSize ?? AES128GCM_RECORD_SIZE;
  if (
    input.plaintext.byteLength > AES128GCM_MAX_PLAINTEXT_BYTES ||
    input.plaintext.byteLength + 1 + AES128GCM_TAG_BYTES > recordSize
  ) {
    throw new Error("Push payload exceeds the aes128gcm record limit.");
  }
  const ecdh = NodeCrypto.createECDH("prime256v1");
  if (input.localPrivateKey !== undefined) {
    ecdh.setPrivateKey(input.localPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublicKey = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(input.userPublicKey);
  const salt = input.salt ?? NodeCrypto.randomBytes(SALT_BYTES);
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, input.userPublicKey, asPublicKey]);
  const ikm = Buffer.from(NodeCrypto.hkdfSync("sha256", ecdhSecret, input.authSecret, keyInfo, 32));
  const cek = Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));
  const record = Buffer.concat([input.plaintext, Buffer.from([0x02])]);
  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(AES128GCM_HEADER_BYTES);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(recordSize, SALT_BYTES);
  header.writeUInt8(asPublicKey.byteLength, SALT_BYTES + 4);
  asPublicKey.copy(header, SALT_BYTES + 5);
  return new Uint8Array(Buffer.concat([header, encrypted]));
}

export function decryptWebPushPayload(input: {
  readonly body: Uint8Array;
  readonly userPrivateKey: Uint8Array;
  readonly userPublicKey: Uint8Array;
  readonly authSecret: Uint8Array;
}): Uint8Array {
  if (input.body.byteLength < AES128GCM_HEADER_BYTES + 1 + AES128GCM_TAG_BYTES) {
    throw new Error("Encrypted push body is too short.");
  }
  const header = Buffer.from(input.body.subarray(0, AES128GCM_HEADER_BYTES));
  const salt = header.subarray(0, SALT_BYTES);
  const recordSize = header.readUInt32BE(SALT_BYTES);
  const idLength = header.readUInt8(SALT_BYTES + 4);
  if (idLength !== P256_UNCOMPRESSED_KEY_BYTES || recordSize < 18) {
    throw new Error("Invalid aes128gcm header.");
  }
  const asPublicKey = header.subarray(SALT_BYTES + 5, AES128GCM_HEADER_BYTES);
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.setPrivateKey(input.userPrivateKey);
  const ecdhSecret = ecdh.computeSecret(asPublicKey);
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, input.userPublicKey, asPublicKey]);
  const ikm = Buffer.from(NodeCrypto.hkdfSync("sha256", ecdhSecret, input.authSecret, keyInfo, 32));
  const cek = Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));
  const ciphertext = input.body.subarray(
    AES128GCM_HEADER_BYTES,
    input.body.byteLength - AES128GCM_TAG_BYTES,
  );
  const authTag = input.body.subarray(input.body.byteLength - AES128GCM_TAG_BYTES);
  const decipher = NodeCrypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = decrypted.byteLength - 1;
  while (end >= 0 && decrypted[end] === 0x00) {
    end -= 1;
  }
  if (end < 0 || decrypted[end] !== 0x02) {
    throw new Error("Invalid aes128gcm padding delimiter.");
  }
  return new Uint8Array(decrypted.subarray(0, end));
}

function stripInlineMarkdown(text: string): string {
  let result = text;
  result = result.replace(/!\[([^\]]*)\]\((?:[^()\s]+|\([^()\s]*\))*\)/g, "$1");
  result = result.replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^()\s]*\))*\)/g, "$1");
  result = result.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  result = result.replace(/<(https?:\/\/[^>\s]+|mailto:[^>\s]+)>/g, "$1");
  result = result.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1");
  result = result.replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, "$1");
  result = result.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1");
  result = result.replace(/\*(?=\S)(.+?)(?<=\S)\*/g, "$1");
  result = result.replace(/(?<![\p{L}\p{N}_])___(?=\S)(.+?)(?<=\S)___(?![\p{L}\p{N}_])/gu, "$1");
  result = result.replace(/(?<![\p{L}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, "$1");
  result = result.replace(/(?<![\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, "$1");
  result = result.replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1");
  return result;
}

function stripLineMarkdown(line: string): string {
  let sentinel = "\uE000";
  while (line.includes(sentinel)) {
    sentinel += "\uE000";
  }
  const codes: Array<string> = [];
  let tokenized = "";
  let cursor = 0;
  while (cursor < line.length) {
    const tickStart = line.indexOf("`", cursor);
    if (tickStart === -1) {
      tokenized += line.slice(cursor);
      break;
    }
    let tickEnd = tickStart;
    while (tickEnd < line.length && line[tickEnd] === "`") {
      tickEnd += 1;
    }
    const fenceLen = tickEnd - tickStart;
    let search = tickEnd;
    let closeStart = -1;
    while (search < line.length) {
      const idx = line.indexOf("`", search);
      if (idx === -1) break;
      let end = idx;
      while (end < line.length && line[end] === "`") end += 1;
      if (end - idx === fenceLen) {
        closeStart = idx;
        break;
      }
      search = end;
    }
    if (closeStart === -1) {
      tokenized += line.slice(cursor, tickEnd);
      cursor = tickEnd;
      continue;
    }
    tokenized += line.slice(cursor, tickStart);
    let code = line.slice(tickEnd, closeStart);
    if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
      code = code.slice(1, -1);
    }
    tokenized += `${sentinel}${codes.length}${sentinel}`;
    codes.push(code);
    cursor = closeStart + fenceLen;
  }
  let stripped = stripInlineMarkdown(tokenized);
  for (let i = 0; i < codes.length; i += 1) {
    stripped = stripped.replace(`${sentinel}${i}${sentinel}`, () => codes[i]!);
  }
  return stripped;
}

export function stripNotificationMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Array<string> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const rawLine of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceChar === null) {
      if (fenceMatch !== null) {
        const marker = fenceMatch[1]!;
        const info = fenceMatch[2]!;
        if (!(marker[0] === "`" && info.includes("`"))) {
          fenceChar = marker[0] as "`" | "~";
          fenceLen = marker.length;
          continue;
        }
      }
    } else {
      if (
        fenceMatch !== null &&
        fenceMatch[1]![0] === fenceChar &&
        fenceMatch[1]!.length >= fenceLen &&
        fenceMatch[2]!.trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
      const trimmedCode = rawLine.trim();
      if (trimmedCode !== "") out.push(trimmedCode);
      continue;
    }

    if (/^ {0,3}\[[^\]]+\]:\s+\S+/.test(rawLine)) continue;
    if (/^ {0,3}(?:[-*_][ \t]*){3,}$/.test(rawLine)) continue;
    if (/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(rawLine)) continue;

    let line = rawLine;
    line = line.replace(/^ {0,3}(?:>[ \t]?)+/, "");
    line = line.replace(/^ {0,3}#{1,6}[ \t]+/, "").replace(/[ \t]+#+[ \t]*$/, "");
    line = line.replace(/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "");
    if (/^\s*\|.*\|\s*$/.test(line)) {
      line = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim())
        .join(" · ");
    }
    const cleaned = stripLineMarkdown(line)
      .replace(/[ \t]{2,}/g, " ")
      .trim();
    if (cleaned !== "") out.push(cleaned);
  }
  return out.join("\n");
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  let cut = maxChars - 1;
  const code = trimmed.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return `${trimmed.slice(0, cut).trimEnd()}…`;
}

export function buildDeclarativePushPayload(notice: MailNotice, origin: string): Uint8Array {
  const title = truncateText(notice.title, PUSH_MAX_TITLE_CHARS) || "New mail";
  let body = truncateText(notice.message, PUSH_MAX_BODY_CHARS);
  const openCount = Math.max(0, Math.trunc(notice.openCount));
  const navigate = new URL(`/mailbox/${encodeURIComponent(notice.mailId)}`, origin).href;
  const encode = (currentBody: string) =>
    Buffer.from(
      JSON.stringify({
        web_push: 8030,
        app_badge: openCount,
        notification: {
          title,
          ...(currentBody === "" ? {} : { body: currentBody }),
          navigate,
          tag: notice.mailId,
        },
      }),
      "utf8",
    );
  let bytes = encode(body);
  while (bytes.byteLength > AES128GCM_MAX_PLAINTEXT_BYTES && body.length > 0) {
    body = truncateText(body, Math.floor(body.length / 2));
    bytes = encode(body);
  }
  return new Uint8Array(bytes);
}
