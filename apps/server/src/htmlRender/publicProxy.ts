import type * as NodeDns from "node:dns";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const LOCAL_ADDRESSES = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  // Azure's virtual public address for its host agent.
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
}
// Block IPv4-carrying IPv6 ranges that translators may route without checking.
for (const [network, prefix] of [
  ["::", 96],
  ["::ffff:0:0:0", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["3fff::", 20],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

// Clash and Mihomo fake-IP DNS answers from here, inside the blocked 198.18.0.0/15.
const FAKE_IP = new NodeNet.BlockList();
FAKE_IP.addSubnet("198.18.0.0", 15, "ipv4");
const MAX_FAKE_IP_HOSTS = 3;

const NAT64 = new NodeNet.BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");
const SIX_TO_FOUR = new NodeNet.BlockList();
SIX_TO_FOUR.addSubnet("2002::", 16, "ipv6");

const ipv6Groups = (address: string) => {
  const bare = address.split("%", 1)[0]!;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(bare);
  const text = dotted
    ? `${bare.slice(0, dotted.index)}${((+dotted[1]! << 8) | +dotted[2]!).toString(16)}:${((+dotted[3]! << 8) | +dotted[4]!).toString(16)}`
    : bare;
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(fill).fill("0"), ...right].map((group) =>
    Number.parseInt(group, 16),
  );
};

// Check the translated IPv4 too, while allowing public NAT64 targets on IPv6-only networks.
const embeddedIPv4 = (address: string) => {
  const at = NAT64.check(address, "ipv6") ? 6 : SIX_TO_FOUR.check(address, "ipv6") ? 1 : -1;
  if (at === -1) return undefined;
  const groups = ipv6Groups(address);
  const high = groups[at] ?? 0;
  const low = groups[at + 1] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
};

/** The networks this machine is on, whose other devices may hold public addresses too. */
const ownNetworks = (networkInterfaces: () => ReturnType<typeof NodeOS.networkInterfaces>) => {
  const own = new NodeNet.BlockList();
  for (const entry of Object.values(networkInterfaces()).flat()) {
    if (!entry) continue;
    const { address, internal } = entry;
    const prefix = Number(entry.cidr?.split("/")[1] ?? 128);
    if (entry.family === "IPv4") own.addSubnet(address, Math.min(prefix, 32), "ipv4");
    // DHCPv6 hands out single addresses of a network that is a /64 all the same. Not so ::1,
    // whose /64 holds every IPv4 address.
    else own.addSubnet(address, internal ? prefix : Math.min(prefix, 64), "ipv6");
  }
  return own;
};

const isLocal = (
  address: string,
  family: number,
  networkInterfaces: () => ReturnType<typeof NodeOS.networkInterfaces>,
): boolean => {
  const type = family === 6 ? "ipv6" : "ipv4";
  if (LOCAL_ADDRESSES.check(address, type) || ownNetworks(networkInterfaces).check(address, type)) {
    return true;
  }
  const embedded = family === 6 ? embeddedIPv4(address) : undefined;
  return embedded !== undefined && isLocal(embedded, 4, networkInterfaces);
};

// Connect only to checked addresses to prevent DNS rebinding.
const publicAddresses = async (
  host: string,
  fakeIpHosts: Map<string, string>,
  networkInterfaces: () => ReturnType<typeof NodeOS.networkInterfaces>,
) => {
  const addresses = NodeNet.isIP(host)
    ? [{ address: host, family: NodeNet.isIP(host) }]
    : await NodeDnsPromises.lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (addresses.length === 0) return undefined;
  const local = addresses.some(({ address, family }) =>
    isLocal(address, family, networkInterfaces),
  );
  if (!local) return addresses;
  const fake =
    !NodeNet.isIP(host) &&
    addresses.every(({ address, family }) => family === 4 && FAKE_IP.check(address, "ipv4"));
  if (fake && fakeIpHosts.size < MAX_FAKE_IP_HOSTS && !fakeIpHosts.has(host)) {
    fakeIpHosts.set(host, addresses[0]!.address);
  }
  return undefined;
};

/** Whether `host` resolves, from this machine, to public addresses only. */
export const resolvesPublicly = async (host: string) =>
  (await publicAddresses(host, new Map(), NodeOS.networkInterfaces)) !== undefined;

const pinned = (host: string, addresses: ReadonlyArray<NodeDns.LookupAddress>) => ({
  host,
  // Try all checked addresses so broken IPv6 routes do not block IPv4 access.
  autoSelectFamily: true,
  lookup: ((_host, options, callback) =>
    options.all
      ? callback(null, [...addresses])
      : callback(null, addresses[0]!.address, addresses[0]!.family)) as NodeNet.LookupFunction,
});

/** How this machine connects to `host`, or undefined unless all its addresses are public. */
export const publicRoute = async (host: string) => {
  const addresses = await publicAddresses(host, new Map(), NodeOS.networkInterfaces);
  return addresses && pinned(host, addresses);
};

// SOCKS5 (RFC 1928) replies: success, refused by rule, host unreachable, command unsupported.
export const socksReply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

const MAX_EARLY_BYTES = 64 * 1024;

export const refuse = (client: NodeNet.Socket, code: number) => {
  client.end(socksReply(code), () => client.destroy());
};

const readRequest = (data: Buffer) => {
  if (data.length < 5) return "short" as const;
  if (data[0] !== 5 || data[2] !== 0) return undefined;
  const type = data[3];
  const end = type === 1 ? 10 : type === 3 ? 7 + data[4]! : type === 4 ? 22 : -1;
  if (end === -1) return undefined;
  if (data.length < end) return "short" as const;
  const host =
    type === 1
      ? [...data.subarray(4, 8)].join(".")
      : type === 3
        ? data.subarray(5, 5 + data[4]!).toString("latin1")
        : Array.from({ length: 8 }, (_, index) =>
            data.readUInt16BE(4 + index * 2).toString(16),
          ).join(":");
  return { command: data[1], host, port: data.readUInt16BE(end - 2), rest: data.subarray(end) };
};

/** Takes over a client that asked for `host` and answers its request. */
type Carry = (
  client: NodeNet.Socket,
  request: { readonly host: string; readonly port: number; readonly rest: Buffer },
) => void;

/**
 * Reaches public addresses only. `admits` decides on each connection before it is answered. With
 * `carry` this machine connects to nothing itself.
 */
export const makePublicProxy = Effect.fn("publicProxy.make")(function* ({
  admits,
  carry,
}: {
  readonly admits?: (client: NodeNet.Socket) => Promise<boolean>;
  readonly carry?: Carry;
} = {}) {
  const networkInterfaces = yield* HostProcess.NetworkInterfaces;
  return yield* Effect.acquireRelease(
    Effect.callback<
      {
        readonly server: NodeNet.Server;
        readonly sockets: Set<NodeNet.Socket>;
        readonly fakeIpHosts: ReadonlyMap<string, string>;
      },
      Error
    >((resume) => {
      const sockets = new Set<NodeNet.Socket>();
      const fakeIpHosts = new Map<string, string>();
      const track = (socket: NodeNet.Socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => socket.destroy());
        return socket;
      };
      const server = NodeNet.createServer((client) => {
        track(client);
        let data = Buffer.alloc(0);
        let greeted = false;
        const onData = (chunk: Buffer) => {
          data = Buffer.concat([data, chunk]);
          if (!greeted) {
            if (data.length < 2 || data.length < 2 + data[1]!) return;
            if (data[0] !== 5 || !data.subarray(2, 2 + data[1]!).includes(0)) {
              return void client.end(Buffer.from([5, 0xff]));
            }
            data = data.subarray(2 + data[1]!);
            greeted = true;
            client.write(Buffer.from([5, 0]));
          }
          const request = readRequest(data);
          if (request === "short") return;
          client.off("data", onData);
          if (request === undefined || request.command !== 1 || request.port === 0) {
            return refuse(client, 7);
          }
          if (carry) return carry(client, request);
          const early: Array<Buffer> = [request.rest];
          let earlyBytes = request.rest.length;
          const holdEarly = (chunk: Buffer) => {
            earlyBytes += chunk.length;
            if (earlyBytes > MAX_EARLY_BYTES) return void client.destroy();
            early.push(chunk);
          };
          client.on("data", holdEarly);
          void publicAddresses(request.host, fakeIpHosts, networkInterfaces).then((addresses) => {
            if (client.destroyed) return;
            client.off("data", holdEarly);
            if (addresses === undefined) return refuse(client, 2);
            client.pause();
            const upstream = track(
              NodeNet.connect({ ...pinned(request.host, addresses), port: request.port }),
            );
            upstream.once("connect", () => {
              const { remoteAddress = "" } = upstream;
              const family = NodeNet.isIP(remoteAddress);
              // This machine may have joined another network since the name was looked up.
              if (family === 0 || isLocal(remoteAddress, family, networkInterfaces)) {
                refuse(client, 2);
                return void upstream.destroy();
              }
              client.write(socksReply(0));
              for (const chunk of early) upstream.write(chunk);
              upstream.pipe(client);
              client.pipe(upstream);
            });
            upstream.on("close", () => client.destroy());
            client.on("close", () => upstream.destroy());
          });
        };
        if (!admits) return void client.on("data", onData);
        void admits(client).then(
          (admitted) => (admitted ? client.on("data", onData) : client.destroy()),
          () => client.destroy(),
        );
      });
      let listening = false;
      server.on("error", (error) => {
        if (!listening) resume(Effect.fail(error));
      });
      server.listen(0, "127.0.0.1", () => {
        listening = true;
        resume(Effect.succeed({ server, sockets, fakeIpHosts }));
      });
    }),
    ({ server, sockets }) =>
      Effect.callback<void>((resume) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resume(Effect.void));
      }),
  ).pipe(
    Effect.map(({ server, fakeIpHosts }) => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      return { port, fakeIpHosts };
    }),
  );
});

/** Covers requests Chrome's Local Network Access misses, including speculation prefetches. */
export const publicProxy = makePublicProxy();
