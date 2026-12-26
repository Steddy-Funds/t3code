import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { parse } from "tldts";

import * as McpWebhookTransport from "./mcp/McpWebhookTransport.ts";

/** Kept small: every icon travels with each listing. */
export const MAX_ICON_BYTES = 24 * 1024;
const MAX_REDIRECTS = 2;
export const LOOKUP_TIMEOUT = "4 seconds";
export const FOUND_TTL_MS = 6 * 60 * 60_000;
export const MISSING_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 1_000;

const VALID_IMAGE_MIME = /^image\/[a-z0-9.+-]+$/;
const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i;

/** Reads at most `limit` bytes; undefined past it. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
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

/**
 * The server's own address, port included, then its registrable domain on the default port
 * (for `example.com:8443` too): `mcp.axiom.co` falls back to `axiom.co`, never a suffix such as
 * `co.uk` or `vercel.app`, and a name under no listed suffix, like `app.localhost`, has none.
 */
export function faviconCandidates(url: URL): ReadonlyArray<string> {
  const own = `${url.protocol}//${url.host}/favicon.ico`;
  const { domain, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
  const fallback =
    domain === null || !(isIcann || isPrivate)
      ? undefined
      : `${url.protocol}//${domain}/favicon.ico`;
  return fallback === undefined || fallback === own ? [own] : [own, fallback];
}

/**
 * Where a redirect may go: only within the origin it came from. Another site's name can resolve to
 * a private address, so an icon behind a cross-site redirect is simply not shown.
 */
export function redirectAllowed(from: URL, to: URL): boolean {
  return to.origin === from.origin;
}

/** Allows a single HTTPS redirect between a domain and its `www.` host on the default port. */
export function logoRedirectAllowed(from: URL, to: URL): boolean {
  if (redirectAllowed(from, to)) return true;
  if (from.protocol !== "https:" || to.protocol !== "https:") return false;
  if (from.port !== "" || to.port !== "") return false;
  const fromHost = from.hostname.toLowerCase();
  const toHost = to.hostname.toLowerCase();
  return toHost === `www.${fromHost}` || fromHost === `www.${toHost}`;
}

interface FetchIconOptions {
  readonly allowRedirect?: (from: URL, to: URL) => Effect.Effect<boolean>;
}

/**
 * An image at this address as a data URL; anything else, or too large, is none.
 * `headers` go only with requests to the address's own origin, which redirects keep to.
 */
export const fetchIconImage = Effect.fn("LogoIcons.fetchIconImage")(function* (
  http: HttpClient.HttpClient,
  address: string,
  headers?: Readonly<Record<string, string>>,
  options: FetchIconOptions = {},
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
    // A response not read for its icon is cancelled, so its connection doesn't stay open.
    const discard = readCapped(response.stream, 0).pipe(Effect.ignore);
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location !== undefined) {
      yield* discard;
      const next = URL.canParse(location, url.href) ? new URL(location, url.href) : undefined;
      if (next === undefined) return undefined;
      // Auth headers must never cross an origin boundary.
      if (headers !== undefined && !redirectAllowed(url, next)) return undefined;
      const allowed =
        options.allowRedirect === undefined
          ? redirectAllowed(url, next)
          : yield* options.allowRedirect(url, next);
      if (!allowed) return undefined;
      url = next;
      continue;
    }
    // Media types are case-insensitive: `Image/PNG` is an image too.
    const type = (response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const validImageType = VALID_IMAGE_MIME.test(type);
    // The `.ico` name stands in for a type only when the server names none of its own.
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

interface LogoIconsOptions {
  readonly checkUrl?: (url: URL) => Effect.Effect<void, McpWebhookTransport.WebhookAddressRejected>;
  readonly urlForDomain?: (domain: string) => URL;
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
  // Look up only the registrable domain, not subdomains.
  const suffix = parse(domain, { allowPrivateDomains: true });
  if (suffix.domain === null || !(suffix.isIcann || suffix.isPrivate)) {
    return undefined;
  }
  return suffix.domain;
};

export const make = Effect.fn("LogoIcons.make")(function* (options: LogoIconsOptions = {}) {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();
  const inFlight = new Map<string, Deferred.Deferred<string | undefined>>();
  const checkUrl = options.checkUrl ?? McpWebhookTransport.make([]).check;
  const urlForDomain =
    options.urlForDomain ?? ((domain: string) => new URL(`https://${domain}/favicon.ico`));

  const lookUp = Effect.fn("LogoIcons.lookUp")(
    function* (domain: string) {
      const url = urlForDomain(domain);
      yield* checkUrl(url);
      let swappedHost = false;
      return yield* fetchIconImage(http, url.href, undefined, {
        allowRedirect: (from, to) => {
          if (redirectAllowed(from, to)) return Effect.succeed(true);
          if (swappedHost || !logoRedirectAllowed(from, to)) return Effect.succeed(false);
          return checkUrl(to).pipe(
            Effect.as(true),
            Effect.tap(() =>
              Effect.sync(() => {
                swappedHost = true;
              }),
            ),
            Effect.orElseSucceed(() => false),
          );
        },
      });
    },
    // The whole lookup, body reads included: a server that stalls gets no icon, not a hung list.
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
    const pending = inFlight.get(domain);
    if (pending !== undefined) {
      return yield* Deferred.await(pending);
    }
    const deferred = yield* Deferred.make<string | undefined>();
    inFlight.set(domain, deferred);
    return yield* lookUp(domain).pipe(
      Effect.tap((icon) =>
        Effect.gen(function* () {
          const finishedAt = yield* Clock.currentTimeMillis;
          if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(domain)) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(domain, { at: finishedAt, icon });
        }),
      ),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (inFlight.get(domain) === deferred) inFlight.delete(domain);
        }).pipe(
          Effect.andThen(
            Deferred.succeed(deferred, Exit.isSuccess(exit) ? exit.value : undefined),
          ),
        ),
      ),
    );
  });

  return LogoIcons.of({ logoFor });
});

const publicTransport = McpWebhookTransport.make([]);

export const layer = Layer.effect(LogoIcons, make({ checkUrl: publicTransport.check })).pipe(
  Layer.provide(publicTransport.layerClient),
);
