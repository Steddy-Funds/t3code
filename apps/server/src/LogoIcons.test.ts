// oxlint-disable effecttsgo/node-builtin-import -- local test server for icon fetch guard tests
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";

import * as LogoIcons from "./LogoIcons.ts";
import { WebhookAddressRejected } from "./mcp/McpWebhookTransport.ts";

const makeServer = (
  handler: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly origin: string; readonly close: () => void }>((resolve) => {
          const server = NodeHttp.createServer(handler);
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as { port: number };
            resolve({ origin: `http://127.0.0.1:${port}`, close: () => server.close() });
          });
        }),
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
  }).pipe(Effect.provide(LogoIcons.layer)),
);

it.effect("a denied subdomain does not fall back to a parent the question never named", () =>
  Effect.gen(function* () {
    const checked: string[] = [];
    const logos = yield* LogoIcons.make({
      checkUrl: (url) => {
        checked.push(url.href);
        return Effect.fail(new WebhookAddressRejected({ message: "Denied" }));
      },
    });
    assert.isUndefined(yield* logos.logoFor("customer.example.com"));
    assert.deepStrictEqual(checked, ["https://customer.example.com/favicon.ico"]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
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
      "ok.example": `${primary.origin}/ok.ico`,
      "redirect.example": `${primary.origin}/same-origin`,
      "cross.example": `${primary.origin}/cross-origin`,
      "big.example": `${primary.origin}/too-big.ico`,
      "html.example": `${primary.origin}/html.ico`,
    };

    const logos = yield* LogoIcons.make({
      checkUrl: () => Effect.void,
      urlForDomain: (domain) => new URL(routeByDomain[domain]!),
    });

    const expected = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`;
    assert.strictEqual(yield* logos.logoFor("ok.example"), expected);
    assert.strictEqual(yield* logos.logoFor("OK.EXAMPLE"), expected);
    assert.strictEqual(hits.get("/ok.ico"), 1);

    assert.strictEqual(yield* logos.logoFor("redirect.example"), expected);
    assert.isUndefined(yield* logos.logoFor("cross.example"));
    assert.strictEqual(otherOriginHits, 0);

    assert.isUndefined(yield* logos.logoFor("big.example"));
    assert.isUndefined(yield* logos.logoFor("html.example"));
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);
