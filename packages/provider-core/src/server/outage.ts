import type { OrchestrationV2ProviderFailureOutage } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const STATUS_PREFIXES = [
  /^(?:Failed to authenticate\.\s+|Please run \/login\s+·\s+)?API Error:\s+(?:Request rejected \((\d{3})\)\s+·\s+|(\d{3})\s+)/iu,
  /^API error (\d{3})(?:\s+\[[^\]]{0,256}\])?:\s+/iu,
  /^unexpected status (\d{3})(?:\s[\p{L}' -]{1,64})?:\s+/iu,
  /^exceeded retry limit, last status: (\d{3})\b/iu,
  /^(?:HTTP\s+|status\s+)?([45]\d{2})(?::\s*|\s+)/iu,
];

const CLI_ADVICE = [
  /\s*This is a server-side issue, usually temporary — try again in a moment[\s\S]*$/u,
  /, url: https?:\/\/\S+[\s\S]*$/u,
];

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(
      Schema.Struct({
        message: Schema.optionalKey(Schema.String),
        type: Schema.optionalKey(Schema.Unknown),
        code: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const SIGN_IN_CODES = new Set([
  "401",
  "UNAUTHENTICATED",
  "ProviderAuthError",
  "authentication_error",
  "authentication_failed",
  "invalid_api_key",
  "unauthorized",
]);
const BILLING_CODES = new Set(["402", "billing_error", "insufficient_quota"]);

const SIGN_IN_TEXT =
  /\bauth_unavailable\b|\bno auth available\b|\bauthentication_error\b|\binvalid x-api-key\b|\binvalid_api_key\b|\bIncorrect API key provided\b|^Invalid API key\b|^Not logged in\b|\bPlease run \/login\b|\bOAuth (?:access )?token (?:has )?(?:expired|been revoked)\b|\b(?:sign|log) in again\b/iu;
const BILLING_TEXT =
  /\bbilling_error\b|\binsufficient_quota\b|\bBilling verification failed\b|\bPayment Required\b|\bcredit balance is (?:too )?low\b|\binsufficient (?:credits?|balance|funds)\b|\bout of credits\b/iu;

const GATEWAY_KEY_BUDGET = /^Gateway budget: key /u;
const GATEWAY_SWITCHED_OFF = /^Gateway: every (\S+) login is switched off\b/u;
const GATEWAY = /^Gateway(?: budget)?: /u;

export interface ProviderWords {
  readonly text: string;
  readonly status: number | undefined;
  readonly codes: ReadonlyArray<string>;
}

export function providerWords(raw: string): ProviderWords {
  let text = raw.trim();
  let status: number | undefined;
  for (const prefix of STATUS_PREFIXES) {
    const match = prefix.exec(text);
    if (match === null) continue;
    status = Number(match[1] ?? match[2]);
    text = text.slice(match[0].length);
    break;
  }
  for (const advice of CLI_ADVICE) text = text.replace(advice, "");
  text = text.trim();
  const codes: Array<string> = [];
  if (text.startsWith("{")) {
    const body = Option.getOrUndefined(decodeErrorBody(text));
    for (const code of [body?.error?.type, body?.error?.code]) {
      if (typeof code === "string") codes.push(code);
    }
    text = (body?.error?.message ?? body?.message ?? body?.detail ?? text).trim();
  }
  return { text: text || raw.trim(), status, codes };
}

export function isGatewayText(words: ProviderWords): boolean {
  return GATEWAY.test(words.text);
}

export function classifyProviderOutage(
  words: ProviderWords,
  known: { readonly status?: number | undefined; readonly code?: string | null | undefined } = {},
): OrchestrationV2ProviderFailureOutage | undefined {
  if (GATEWAY_KEY_BUDGET.test(words.text)) return "key_budget";
  if (GATEWAY_SWITCHED_OFF.test(words.text)) return "switched_off";
  if (isGatewayText(words)) return undefined;
  const status = known.status ?? words.status;
  const codes = [
    ...(status === undefined ? [] : [String(status)]),
    ...(known.code == null ? [] : [known.code.replace(/^api_error_/u, "")]),
    ...words.codes,
  ];
  if (codes.some((code) => BILLING_CODES.has(code)) || BILLING_TEXT.test(words.text)) {
    return "billing";
  }
  if (codes.some((code) => SIGN_IN_CODES.has(code))) return "sign_in";
  return status !== 429 && SIGN_IN_TEXT.test(words.text) ? "sign_in" : undefined;
}

export function outageVendor(text: string): string | undefined {
  return (/\bproviders=([\w.-]+)(?=,?\s|\)|$)/u.exec(text) ?? GATEWAY_SWITCHED_OFF.exec(text))?.[1];
}

export function outageFixUrl(text: string): string | undefined {
  return /\bhttps:\/\/[^\s<>"']+/iu.exec(text)?.[0].replace(/[),.;!?\]]+$/u, "");
}

export function resetAfterMs(text: string): number | undefined {
  const match = /\((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)\s*$/u.exec(text);
  if (match === null) return undefined;
  const ms =
    (Number(match[1] ?? 0) * 3_600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1_000;
  return ms > 0 ? ms : undefined;
}
