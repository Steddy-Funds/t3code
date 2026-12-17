// Plain HTTP on 127.0.0.1:8317 for local clients, forwarded to the CLIProxyAPI
// hub at HUB_URL; clients need no proxy settings and keep sending their own key.
// - A tailnet hub (*.ts.net): raw TCP, TLS through tailscaled's outbound HTTP
//   proxy. Userspace networking has no TUN, so this is the only way out to the
//   tailnet.
// - Any other hub (a public gateway such as the Railway inference gateway): a
//   reverse proxy that sends each request with the hub's own Host, which a
//   router like Railway's needs; raw bytes would carry 127.0.0.1:8317.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as NodeUrl from "node:url";

export const isTailnetHub = (hub) => hub.hostname.endsWith(".ts.net");

// Hop-by-hop headers stay on their own hop.
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"]);

export function createDirectForwarder(hub) {
  const client = hub.protocol === "https:" ? NodeHttps : NodeHttp;
  const agent = new client.Agent({ keepAlive: true });
  const base = hub.pathname.replace(/\/+$/, "");
  return NodeHttp.createServer((req, res) => {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) if (!HOP.has(name)) headers[name] = value;
    headers.host = hub.host;
    const upstream = client.request(
      {
        protocol: hub.protocol,
        hostname: hub.hostname,
        port: hub.port || undefined,
        method: req.method,
        path: base + req.url,
        headers,
        agent,
      },
      (up) => {
        const out = {};
        for (const [name, value] of Object.entries(up.headers)) if (!HOP.has(name)) out[name] = value;
        res.writeHead(up.statusCode, up.statusMessage, out);
        res.flushHeaders();
        NodeStream.pipeline(up, res, () => {});
      },
    );
    // A stalled dial is answered while the client can still retry; a slow
    // stream (a long completion) is not cut off once it has started.
    upstream.setTimeout(15_000, () => upstream.destroy(new Error("timed out")));
    upstream.once("response", () => upstream.setTimeout(0));
    upstream.on("error", (err) => {
      if (res.headersSent) return res.destroy();
      const body = JSON.stringify({ error: `hub unreachable: ${err.code || err.message}` });
      res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    NodeStream.pipeline(req, upstream, () => {});
  });
}

const main = () => {
  const hub = new URL(process.env.HUB_URL || "https://omarchy.tail43a582.ts.net:8317");
  const listenPort = Number(process.env.HUB_LOCAL_PORT || 8317);
  if (!isTailnetHub(hub)) {
    createDirectForwarder(hub).listen(listenPort, "127.0.0.1", () =>
      console.log(`hub forwarder: 127.0.0.1:${listenPort} -> ${hub.origin} direct`),
    );
    return;
  }
  tailnetForwarder(hub, listenPort);
};

function tailnetForwarder(hub, listenPort) {
  const target = `${hub.hostname}:${hub.port || 443}`;
  const proxyPort = Number(process.env.TS_HTTP_PROXY_PORT || 1055);

  function refuse(client, reason) {
    const body = JSON.stringify({ error: `hub unreachable: ${reason}` });
    client.end(
      `HTTP/1.1 502 Bad Gateway\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
  }

  const server = NodeNet.createServer((client) => {
    client.pause();
    let piped = false;
    const tunnel = NodeNet.connect(proxyPort, "127.0.0.1", () =>
      tunnel.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
    );
    // A tailnet outage stalls the dial; answer while the client can still retry.
    tunnel.setTimeout(15_000, () => tunnel.destroy(new Error("timed out")));
    client.on("error", () => {});
    client.on("close", () => tunnel.destroy());
    tunnel.on("error", (err) => {
      if (!piped) refuse(client, `tailscale proxy: ${err.code || err.message}`);
    });
    let head = Buffer.alloc(0);
    const onHead = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 8192) tunnel.destroy(new Error("oversized CONNECT reply"));
        return;
      }
      tunnel.off("data", onHead);
      tunnel.pause();
      const status = head.toString("latin1", 0, head.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01] 200\b/.test(status)) {
        tunnel.destroy();
        return refuse(client, `tailscale proxy answered ${status.slice(0, 80)}`);
      }
      if (end + 4 < head.length) tunnel.unshift(head.subarray(end + 4));
      const tls = NodeTls.connect({ socket: tunnel, servername: hub.hostname });
      tls.once("error", (err) => refuse(client, `TLS: ${err.code || err.message}`));
      tls.once("secureConnect", () => {
        piped = true;
        tunnel.setTimeout(0);
        tls.removeAllListeners("error");
        client.resume();
        NodeStream.pipeline(client, tls, client, () => {});
      });
    };
    tunnel.on("data", onHead);
  });

  server.listen(listenPort, "127.0.0.1", () =>
    console.log(`hub forwarder: 127.0.0.1:${listenPort} -> ${target} via tailscale`),
  );
}

if (process.argv[1] && NodeUrl.pathToFileURL(process.argv[1]).href === import.meta.url) main();
