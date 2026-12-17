import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeTest from "node:test";
import { createDirectForwarder, isTailnetHub } from "./hub-forward.mjs";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const start = async (t, server) => {
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return port;
};

const request = (port, { method = "GET", path = "/", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = NodeHttp.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });

NodeTest.test("tailnet hubs are told apart from public ones", () => {
  NodeAssert.equal(isTailnetHub(new URL("https://omarchy.tail43a582.ts.net:8317")), true);
  NodeAssert.equal(isTailnetHub(new URL("https://inference-gateway-qa-bot.up.railway.app")), false);
});

NodeTest.test("direct mode sends the hub's Host, the path, the key and the body", async (t) => {
  let seen;
  const hubPort = await start(
    t,
    NodeHttp.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen = { host: req.headers.host, url: req.url, key: req.headers["x-api-key"], body: Buffer.concat(chunks).toString() };
        res.writeHead(201, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    }),
  );
  const port = await start(t, createDirectForwarder(new URL(`http://localhost:${hubPort}/base/`)));
  const res = await request(port, {
    method: "POST",
    path: "/v1/messages?beta=true",
    headers: { "x-api-key": "k", "content-type": "application/json" },
    body: '{"a":1}',
  });
  NodeAssert.equal(res.status, 201);
  NodeAssert.equal(res.body, '{"ok":true}');
  NodeAssert.deepEqual(seen, { host: `localhost:${hubPort}`, url: "/base/v1/messages?beta=true", key: "k", body: '{"a":1}' });
});

NodeTest.test("direct mode streams a response as it arrives", async (t) => {
  const hubPort = await start(
    t,
    NodeHttp.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 50);
    }),
  );
  const port = await start(t, createDirectForwarder(new URL(`http://127.0.0.1:${hubPort}`)));
  const res = await request(port, { path: "/v1/messages" });
  NodeAssert.equal(res.headers["content-type"], "text/event-stream");
  NodeAssert.equal(res.body, "data: one\n\ndata: two\n\n");
});

NodeTest.test("direct mode answers 502 with the reason when the hub is down", async (t) => {
  const dead = NodeHttp.createServer();
  const deadPort = await listen(dead);
  await new Promise((resolve) => dead.close(resolve));
  const port = await start(t, createDirectForwarder(new URL(`http://127.0.0.1:${deadPort}`)));
  const res = await request(port, { path: "/v1/models" });
  NodeAssert.equal(res.status, 502);
  NodeAssert.match(JSON.parse(res.body).error, /^hub unreachable: ECONNREFUSED/);
});
