import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpClient, McpProtocol } from "effect/ai";
import { HttpClient } from "effect/http";

import {
  FOUND_TTL_MS,
  LOOKUP_TIMEOUT,
  MAX_ICON_BYTES,
  MISSING_TTL_MS,
  faviconCandidates,
  fetchIconImage,
  redirectAllowed,
} from "../LogoIcons.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

export { faviconCandidates, redirectAllowed };

export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    readonly iconFor: (
      url: string,
      headers?: Readonly<Record<string, string>>,
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();

  const advertised = Effect.fn("McpServerIcons.advertised")(
    function* (url: URL, headers: Readonly<Record<string, string>>) {
      const client = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
        Effect.provideServiceEffect(
          McpClient.Transport,
          McpClient.http({ url, protocol: McpProtocol.v2025_11_25, headers }),
        ),
      );
      return client.serverInfo?.icons?.[0]?.src;
    },
    Effect.scoped,
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.orElseSucceed(() => undefined),
  );

  // Only inline data or same-origin URLs are fetched so an external host cannot pivot to a private IP.
  const advertisedImage = (
    server: URL,
    source: string,
    headers: Readonly<Record<string, string>>,
  ) => {
    if (source.startsWith("data:image/")) {
      return Effect.succeed(source.length <= (MAX_ICON_BYTES * 4) / 3 + 64 ? source : undefined);
    }
    const address = URL.canParse(source, server.href) ? new URL(source, server.href) : undefined;
    return address !== undefined && address.origin === server.origin
      ? fetchIconImage(http, address.href, headers).pipe(Effect.orElseSucceed(() => undefined))
      : Effect.undefined;
  };

  const lookUp = Effect.fn("McpServerIcons.lookUp")(
    function* (destination: URL, headers: Readonly<Record<string, string>> | undefined) {
      if (headers !== undefined) {
        const source = yield* advertised(destination, headers);
        const icon =
          source === undefined ? undefined : yield* advertisedImage(destination, source, headers);
        if (icon !== undefined) return icon;
      }
      for (const candidate of faviconCandidates(destination)) {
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

  const iconFor = Effect.fn("McpServerIcons.iconFor")(function* (
    url: string,
    headers?: Readonly<Record<string, string>>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = `${headers === undefined ? "public" : "signed-in"}\n${url}`;
    const cached = cache.get(key);
    if (
      cached !== undefined &&
      now - cached.at < (cached.icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS)
    ) {
      return cached.icon;
    }
    const destination = parseCredentialDestination(url);
    if (destination === undefined) return undefined;
    const icon = yield* lookUp(destination, headers);
    cache.set(key, { at: now, icon });
    return icon;
  });

  return McpServerIcons.of({ iconFor });
});

export const layer = Layer.effect(McpServerIcons, make);
