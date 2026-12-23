import type {
  EnvironmentId,
  PreviewEvent,
  PreviewService,
  PreviewSessionSnapshot,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { mintMediaTicket } from "./deviceHubAccess.ts";

const TICKET_REFRESH_MARGIN_MS = 30_000;

/**
 * A sandbox's pages arrive on a host that resolves nowhere, so a client that knows no sandboxes
 * can't load its own localhost for them. The tab loads localhost, over that sandbox's tunnel.
 */
const localhostUrl = (url: string) =>
  url.replace(/^(https?:\/\/)sandbox\.invalid(?=[:/?#]|$)/i, "$1localhost");

export function localPreviewSnapshot(snapshot: PreviewSessionSnapshot): PreviewSessionSnapshot {
  const { navStatus } = snapshot;
  if (navStatus._tag === "Idle") return snapshot;
  const url = localhostUrl(navStatus.url);
  return url === navStatus.url ? snapshot : { ...snapshot, navStatus: { ...navStatus, url } };
}

export function localPreviewEvent(event: PreviewEvent): PreviewEvent {
  switch (event.type) {
    case "opened":
    case "navigated":
    case "resized":
      return { ...event, snapshot: localPreviewSnapshot(event.snapshot) };
    case "failed":
      return { ...event, url: localhostUrl(event.url) };
    case "closed":
      return event;
  }
}

/**
 * The sandbox job behind `url`'s port, where one of the thread's tabs already shows it. Not a tab of
 * the server's browser: it follows the port, so the job it was opened with may have ended.
 */
export function sandboxServiceAt(
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
  url: string,
): PreviewService | undefined {
  const { port, protocol } = new URL(url);
  const wanted = Number(port || (protocol === "https:" ? 443 : 80));
  return sessions.find(({ runtime, service }) => runtime !== "server" && service?.port === wanted)
    ?.service;
}

/**
 * Reads an environment's loopback tunnel URL (`/api/preview/tunnel` with a media ticket) for a
 * native webview proxy. Tickets are reused until shortly before they expire, and reading the
 * prepared connection re-mints for the route in use after a route switch. With a `service`, the
 * tunnel ends at that sandbox job instead of the environment's own loopback.
 */
export function createPreviewTunnelUrlReader<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}) {
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));
        // Mid-reconnect, wait for the connection rather than refuse the page; the read times out.
        if (prepared === null) return Effect.never;
        // The proxy cannot send cookies, so only ticketed connections tunnel.
        if (prepared.httpAuthorization === null) return Effect.succeed(null);
        return mintMediaTicket(prepared).pipe(
          Effect.map((ticket) => {
            const url = new URL(
              environmentEndpointUrl(prepared.httpBaseUrl, "/api/preview/tunnel").replace(
                /^http/,
                "ws",
              ),
            );
            url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
            return {
              url: url.toString(),
              expiresAtMillis: DateTime.toEpochMillis(ticket.expiresAt),
            };
          }),
        );
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-tunnel-access:${environmentId}`)),
  );

  return (environmentId: EnvironmentId, service?: PreviewService): Promise<string | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(environmentId);
        const current = input.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;
        const reusable =
          AsyncResult.isSuccess(current) &&
          current.value !== null &&
          current.value.expiresAtMillis - now > TICKET_REFRESH_MARGIN_MS;
        if (!reusable && !current.waiting) input.registry.refresh(atom);
        const access = yield* AtomRegistry.getResult(input.registry, atom, {
          suspendOnWaiting: true,
        });
        if (access === null || service === undefined) return access?.url ?? null;
        const url = new URL(access.url);
        url.searchParams.set("threadId", service.threadId);
        url.searchParams.set("serviceJobId", service.serviceJobId);
        return url.toString();
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
}
