// oxlint-disable effecttsgo/node-builtin-import -- local test server for icon fetch guard tests
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as LogoIcons from "./LogoIcons.ts";
import * as McpWebhookTransport from "./mcp/McpWebhookTransport.ts";

const makeServer = (
  handler: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly origin: string; readonly port: number; readonly close: () => void }>(
          (resolve) => {
            const server = NodeHttp.createServer(handler);
            server.listen(0, "127.0.0.1", () => {
              const { port } = server.address() as { port: number };
              resolve({ origin: `http://127.0.0.1:${port}`, port, close: () => server.close() });
            });
          },
        ),
    ),
    (server) => Effect.sync(server.close),
  );

it.effect("refuses non-public and invalid domains under the default public layer", () =>
  Effect.gen(function* () {
    const logos = yield* LogoIcons.LogoIcons;
    assert.isUndefined(yield* logos.logoFor("localhost"));
    assert.isUndefined(yield* logos.logoFor("127.0.0.1"));
    assert.isUndefined(yield* logos.logoFor("169.254.169.254"));
    assert.isUndefined(yield* logos.logoFor("10.0.0.1"));
    assert.isUndefined(yield* logos.logoFor("https://example.com"));
    assert.isUndefined(yield* logos.logoFor("example.com/favicon.ico"));
    assert.isUndefined(yield* logos.logoFor("example.com:8443"));
    assert.isUndefined(yield* logos.logoFor("app.localhost"));
    assert.isUndefined(yield* logos.logoFor("co.uk"));
    assert.isUndefined(yield* logos.logoFor("vercel.app"));
  }).pipe(Effect.provide(LogoIcons.layer)),
);

it.effect("looks up only the registrable domain, never a longer per-mail subdomain", () =>
  Effect.gen(function* () {
    const checked: string[] = [];
    const logos = yield* LogoIcons.make({
      checkUrl: (url) => {
        checked.push(url.href);
        return Effect.fail(new McpWebhookTransport.WebhookAddressRejected({ message: "Denied" }));
      },
    });
    assert.isUndefined(yield* logos.logoFor("mail-4711.customer.example.com"));
    assert.isUndefined(yield* logos.logoFor("mail-4712.acme.vercel.app"));
    assert.deepStrictEqual(checked, [
      "https://example.com/favicon.ico",
      "https://acme.vercel.app/favicon.ico",
    ]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("refuses a public domain name that resolves to a private address", () =>
  Effect.gen(function* () {
    let serverHits = 0;
    const local = yield* makeServer((_request, response) => {
      serverHits += 1;
      response.writeHead(200, { "content-type": "image/png" });
      response.end("secret");
    });

    const lookupPrivate: McpWebhookTransport.DnsLookupAll = (_hostname, _options, callback) =>
      callback(null, [{ address: "127.0.0.1", family: 4 }]);

    const transport = McpWebhookTransport.make([], lookupPrivate);
    const logos = yield* LogoIcons.make({
      checkUrl: transport.check,
      urlForDomain: (domain) => new URL(`http://${domain}:${local.port}/favicon.ico`),
    }).pipe(Effect.provide(transport.layerClient));
    assert.isUndefined(yield* logos.logoFor("internal.example.com"));
    assert.strictEqual(serverHits, 0);

    // Even if checkUrl passed before a DNS rebind, the pinned client rejects connecting to 127.0.0.1.
    const rebound = yield* LogoIcons.make({
      checkUrl: () => Effect.void,
      urlForDomain: (domain) => new URL(`http://${domain}:${local.port}/favicon.ico`),
    }).pipe(Effect.provide(transport.layerClient));
    assert.isUndefined(yield* rebound.logoFor("rebind.example.com"));
    assert.strictEqual(serverHits, 0);
  }).pipe(Effect.scoped),
);

it.effect(
  "allows one https redirect between a domain and www., still checking public addresses",
  () =>
    Effect.gen(function* () {
      assert.isTrue(
        LogoIcons.logoRedirectAllowed(
          new URL("https://example.com/favicon.ico"),
          new URL("https://www.example.com/favicon.ico"),
        ),
      );
      assert.isTrue(
        LogoIcons.logoRedirectAllowed(
          new URL("https://www.example.com/favicon.ico"),
          new URL("https://example.com/favicon.ico"),
        ),
      );
      assert.isFalse(
        LogoIcons.logoRedirectAllowed(
          new URL("https://example.com/favicon.ico"),
          new URL("http://www.example.com/favicon.ico"),
        ),
      );
      assert.isFalse(
        LogoIcons.logoRedirectAllowed(
          new URL("https://example.com/favicon.ico"),
          new URL("https://www.example.com:8443/favicon.ico"),
        ),
      );
      assert.isFalse(
        LogoIcons.logoRedirectAllowed(
          new URL("https://example.com/favicon.ico"),
          new URL("https://other-example.com/favicon.ico"),
        ),
      );

      const requested: Array<string> = [];
      const checked: Array<string> = [];
      const client = HttpClient.make((request) => {
        requested.push(request.url);
        if (request.url === "https://www-ok-example.com/favicon.ico") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: 302,
                headers: { location: "https://www.www-ok-example.com/favicon.ico" },
              }),
            ),
          );
        }
        if (request.url === "https://www.www-ok-example.com/favicon.ico") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("png-bytes", { status: 200, headers: { "content-type": "image/png" } }),
            ),
          );
        }
        if (request.url === "https://pingpong-example.com/favicon.ico") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: 302,
                headers: { location: "https://www.pingpong-example.com/favicon.ico" },
              }),
            ),
          );
        }
        if (request.url === "https://www.pingpong-example.com/favicon.ico") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: 302,
                headers: { location: "https://pingpong-example.com/real.png" },
              }),
            ),
          );
        }
        if (request.url === "https://private-www-example.com/favicon.ico") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: 302,
                headers: { location: "https://www.private-www-example.com/favicon.ico" },
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      });

      const logos = yield* LogoIcons.make({
        checkUrl: (url) => {
          checked.push(url.href);
          if (url.hostname === "www.private-www-example.com") {
            return Effect.fail(
              new McpWebhookTransport.WebhookAddressRejected({ message: "Private" }),
            );
          }
          return Effect.void;
        },
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      const expected = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`;
      assert.strictEqual(yield* logos.logoFor("www-ok-example.com"), expected);
      assert.isUndefined(yield* logos.logoFor("pingpong-example.com"));
      assert.isUndefined(yield* logos.logoFor("private-www-example.com"));
      assert.include(checked, "https://www.www-ok-example.com/favicon.ico");
      assert.include(checked, "https://www.private-www-example.com/favicon.ico");
      assert.notInclude(requested, "https://www.private-www-example.com/favicon.ico");
      assert.notInclude(requested, "https://pingpong-example.com/real.png");
    }),
);

it.effect("deduplicates concurrent lookups for the same registrable domain", () =>
  Effect.gen(function* () {
    let calls = 0;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        calls += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return HttpClientResponse.fromWeb(
          request,
          new Response("png-bytes", { status: 200, headers: { "content-type": "image/png" } }),
        );
      }),
    );

    const logos = yield* LogoIcons.make({ checkUrl: () => Effect.void }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );
    const first = yield* Effect.forkChild(logos.logoFor("burst-example.com"));
    yield* Deferred.await(started);
    const second = yield* Effect.forkChild(logos.logoFor("burst-example.com"));
    const third = yield* Effect.forkChild(logos.logoFor("sub.burst-example.com"));
    const fourth = yield* Effect.forkChild(logos.logoFor("BURST-EXAMPLE.COM"));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    const results = yield* Effect.forEach([first, second, third, fourth], Fiber.join, {
      concurrency: "unbounded",
    });
    const expected = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`;
    assert.deepStrictEqual(results, [expected, expected, expected, expected]);
    assert.strictEqual(calls, 1);
  }),
);

it.effect("fetches, caches, and enforces same-origin redirects, media type, and size cap", () =>
  Effect.gen(function* () {
    const hits = new Map<string, number>();
    let otherOriginHits = 0;

    const other = yield* makeServer((_request, response) => {
      otherOriginHits += 1;
      response.writeHead(200, { "content-type": "image/png" });
      response.end("png");
    });

    const primary = yield* makeServer((request, response) => {
      const url = request.url ?? "/";
      hits.set(url, (hits.get(url) ?? 0) + 1);
      if (url === "/ok.ico") {
        response.writeHead(200, { "content-type": "image/png" });
        return response.end("png-bytes");
      }
      if (url === "/same-origin") {
        response.writeHead(302, { location: "/ok.ico" });
        return response.end();
      }
      if (url === "/cross-origin") {
        response.writeHead(302, { location: `${other.origin}/secret.png` });
        return response.end();
      }
      if (url === "/too-big.ico") {
        response.writeHead(200, { "content-type": "image/png" });
        return response.end(Buffer.alloc(LogoIcons.MAX_ICON_BYTES + 1, 1));
      }
      if (url === "/html.ico") {
        response.writeHead(200, { "content-type": "text/html" });
        return response.end("<html>nope</html>");
      }
      response.writeHead(404);
      response.end();
    });

    const routeByDomain: Record<string, string> = {
      "ok-example.com": `${primary.origin}/ok.ico`,
      "redirect-example.com": `${primary.origin}/same-origin`,
      "cross-example.com": `${primary.origin}/cross-origin`,
      "big-example.com": `${primary.origin}/too-big.ico`,
      "html-example.com": `${primary.origin}/html.ico`,
    };

    const logos = yield* LogoIcons.make({
      checkUrl: () => Effect.void,
      urlForDomain: (domain) => new URL(routeByDomain[domain]!),
    });

    const expected = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`;
    assert.strictEqual(yield* logos.logoFor("ok-example.com"), expected);
    assert.strictEqual(yield* logos.logoFor("sub.OK-EXAMPLE.COM"), expected);
    assert.strictEqual(hits.get("/ok.ico"), 1);

    assert.strictEqual(yield* logos.logoFor("redirect-example.com"), expected);
    assert.isUndefined(yield* logos.logoFor("cross-example.com"));
    assert.strictEqual(otherOriginHits, 0);

    assert.isUndefined(yield* logos.logoFor("big-example.com"));
    assert.isUndefined(yield* logos.logoFor("html-example.com"));
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);
