// oxlint-disable-next-line effecttsgo/node-builtin-import -- Push endpoint guards resolve hostnames at the socket boundary.
import * as NodeDns from "node:dns";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Push endpoint guards inspect IP literals and install a Node lookup callback.
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isGloballyRoutable } from "../mcp/McpWebhookTransport.ts";

const ALLOWED_EXACT_PUSH_HOSTS = new Set([
  "web.push.apple.com",
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".push.apple.com",
  ".push.services.mozilla.com",
  ".notify.windows.com",
  ".wns.windows.com",
  ".notify.live.net",
  ".push.samsungosp.com",
] as const;

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class MailPushEndpointRejected extends Schema.TaggedError<MailPushEndpointRejected>()(
  "MailPushEndpointRejected",
  {
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Push endpoint rejected: ${this.reason}.`;
  }
}

const normalizedHostOf = (url: URL): string =>
  url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();

export function isAllowedPushServiceHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.length > 253 ||
    host.endsWith(".") ||
    NodeNet.isIP(host) !== 0
  ) {
    return false;
  }
  const labels = host.split(".");
  if (!labels.every((label) => DNS_LABEL_PATTERN.test(label))) {
    return false;
  }
  if (ALLOWED_EXACT_PUSH_HOSTS.has(host)) {
    return true;
  }
  return ALLOWED_PUSH_HOST_SUFFIXES.some(
    (suffix) => host.length > suffix.length && host.endsWith(suffix),
  );
}

export function parsePushEndpoint(
  raw: string,
  allowedTestHosts?: ReadonlySet<string>,
): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "" || url.hash !== "") return null;
  const host = normalizedHostOf(url);
  if (allowedTestHosts?.has(host)) {
    return url;
  }
  if (url.port !== "" && url.port !== "443") return null;
  return isAllowedPushServiceHost(host) ? url : null;
}

export function parsePushOrigin(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.origin === "null"
  ) {
    return null;
  }
  return raw === url.origin || (url.port === "" && raw === `${url.origin}:443`)
    ? url.origin
    : null;
}

const resolveAll = (host: string) =>
  Effect.callback<ReadonlyArray<NodeDns.LookupAddress>, Error>((resume) => {
    NodeDns.lookup(host, { all: true }, (error, addresses) =>
      resume(error === null ? Effect.succeed(addresses) : Effect.fail(error)),
    );
  });

export interface MailPushTransportOptions {
  readonly allowedTestHosts?: ReadonlyArray<string>;
  readonly ca?: string | Buffer;
}

export function makePushTransport(options?: MailPushTransportOptions) {
  const allowedTestHosts =
    options?.allowedTestHosts === undefined
      ? undefined
      : new Set(options.allowedTestHosts.map((host) => host.trim().toLowerCase()));

  const checkEndpoint = Effect.fn("MailPushEndpoint.check")(function* (raw: string) {
    const url = parsePushEndpoint(raw, allowedTestHosts);
    if (url === null) {
      return yield* new MailPushEndpointRejected({
        reason: "not an allowed browser push service https endpoint",
      });
    }
    const host = normalizedHostOf(url);
    if (allowedTestHosts?.has(host)) {
      return url;
    }
    const addresses = yield* resolveAll(host).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError(
        (cause) =>
          new MailPushEndpointRejected({
            reason: "push host could not be resolved",
            cause,
          }),
      ),
    );
    if (addresses.length === 0 || !addresses.every((entry) => isGloballyRoutable(entry.address))) {
      return yield* new MailPushEndpointRejected({
        reason: "push host resolved to a non-public address",
      });
    }
    return url;
  });

  const lookup: NodeNet.LookupFunction = (hostname, lookupOptions, callback) => {
    NodeDns.lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      const host = hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
      if (
        !allowedTestHosts?.has(host) &&
        (addresses.length === 0 ||
          addresses.some((address) => !isGloballyRoutable(address.address)))
      ) {
        return callback(
          Object.assign(new Error("Push endpoint resolved to a non-public address"), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };

  return {
    parse: (raw: string) => parsePushEndpoint(raw, allowedTestHosts),
    checkEndpoint,
    layerClient: NodeHttpClient.layerNodeHttpOptions({
      lookup,
      ...(options?.ca === undefined ? {} : { ca: options.ca }),
    }),
  };
}
