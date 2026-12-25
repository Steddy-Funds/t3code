import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { parse } from "tldts";

import * as McpWebhookTransport from "./mcp/McpWebhookTransport.ts";

export const MAX_ICON_BYTES = 24 * 1024;
const MAX_REDIRECTS = 2;
export const LOOKUP_TIMEOUT = "4 seconds";
export const FOUND_TTL_MS = 6 * 60 * 60_000;
export const MISSING_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 1_000;

const VALID_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/;
const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i;

export const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        if (size <= limit) chunks.push(chunk);
        return size <= limit;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (size > limit) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    );
  });

export function faviconCandidates(url: URL): ReadonlyArray<string> {
  const own = `${url.protocol}//${url.host}/favicon.ico`;
  const { domain, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
  const fallback =
    domain === null || !(isIcann || isPrivate)
      ? undefined
      : `${url.protocol}//${domain}/favicon.ico`;
  return fallback === undefined || fallback === own ? [own] : [own, fallback];
}

// Cross-origin redirects could target a private address behind a public host.
export function redirectAllowed(from: URL, to: URL): boolean {
  return to.origin === from.origin;
}

export const fetchIconImage = Effect.fn("LogoIcons.fetchIconImage")(function* (
  http: HttpClient.HttpClient,
  address: string,
  headers?: Readonly<Record<string, string>>,
) {
  let url = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = yield* http
      .execute(HttpClientRequest.get(url.toString(), headers === undefined ? {} : { headers }))
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
    const discard = readCapped(response.stream, 0).pipe(Effect.ignore);
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location !== undefined) {
      yield* discard;
      const next = URL.canParse(location, url.href) ? new URL(location, url.href) : undefined;
      if (next === undefined || !redirectAllowed(url, next)) return undefined;
      url = next;
      continue;
    }
    const type = (response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const validImageType = VALID_IMAGE_MIME.test(type);
    const untypedIco =
      url.pathname.endsWith(".ico") && (type === "" || type === "application/octet-stream");
    if (response.status !== 200 || !(validImageType || untypedIco)) {
      yield* discard;
      return undefined;
    }
    const bytes = yield* readCapped(response.stream, MAX_ICON_BYTES);
    if (bytes === undefined || bytes.byteLength === 0) return undefined;
    const mime = validImageType ? type : "image/x-icon";
    return `data:${mime};base64,${Base64.encode(bytes)}`;
  }
  return undefined;
});

export class LogoIcons extends Context.Service<
  LogoIcons,
  {
    readonly logoFor: (domain: string) => Effect.Effect<string | undefined>;
  }
>()("t3/LogoIcons") {}

export interface LogoIconsOptions {
  readonly checkUrl?: (url: URL) => Effect.Effect<void, McpWebhookTransport.WebhookAddressRejected>;
  readonly candidatesForDomain?: (domain: string) => ReadonlyArray<string>;
}

const normalizePublicDomain = (raw: string): string | undefined => {
  const domain = raw.trim().toLowerCase();
  if (domain.length === 0 || domain.length > 253 || !DOMAIN_PATTERN.test(domain)) {
    return undefined;
  }
  if (!URL.canParse(`https://${domain}/`)) return undefined;
  const parsed = new URL(`https://${domain}/`);
  if (parsed.protocol !== "https:" || parsed.hostname !== domain || parsed.port !== "") {
    return undefined;
  }
  return domain;
};

const defaultCandidates = (domain: string): ReadonlyArray<string> =>
  faviconCandidates(new URL(`https://${domain}/`));

export const make = Effect.fn("LogoIcons.make")(function* (options: LogoIconsOptions = {}) {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();
  const checkUrl = options.checkUrl ?? McpWebhookTransport.make([]).check;
  const candidatesForDomain = options.candidatesForDomain ?? defaultCandidates;

  const lookUp = Effect.fn("LogoIcons.lookUp")(
    function* (domain: string) {
      for (const candidate of candidatesForDomain(domain)) {
        if (!URL.canParse(candidate)) continue;
        const url = new URL(candidate);
        const allowed = yield* checkUrl(url).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!allowed) continue;
        const icon = yield* fetchIconImage(http, candidate).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (icon !== undefined) return icon;
      }
      return undefined;
    },
    Effect.timeout(LOOKUP_TIMEOUT),
    Effect.orElseSucceed(() => undefined),
  );

  const logoFor = Effect.fn("LogoIcons.logoFor")(function* (rawDomain: string) {
    const domain = normalizePublicDomain(rawDomain);
    if (domain === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const cached = cache.get(domain);
    if (
      cached !== undefined &&
      now - cached.at < (cached.icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS)
    ) {
      return cached.icon;
    }
    const icon = yield* lookUp(domain);
    if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(domain)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(domain, { at: now, icon });
    return icon;
  });

  return LogoIcons.of({ logoFor });
});

const publicTransport = McpWebhookTransport.make([]);

export const layer = Layer.effect(LogoIcons, make({ checkUrl: publicTransport.check })).pipe(
  Layer.provide(publicTransport.layerClient),
);
