// The ports of a sandbox's `localhost` that T3 carries to a machine. All accounts in the sandbox
// share that `localhost`, so each connection is taken only from the account the port is for.
// oxlint-disable effecttsgo/node-builtin-import -- This process runs alone in the sandbox, outside the server's services.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import type { ComputeFailure } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { failure } from "../Core.ts";
import type { Bytes } from "./Frames.ts";
import { answered, carry, waiting as stillWaiting } from "./Sockets.ts";

const HOSTS = ["127.0.0.1", "::1"];
const MOST_WAITING = 64;
/** How long T3 may take to fetch a connection. A closed port refuses its connections after it. */
const FETCHED_WITHIN = "5 seconds";

interface Waiting {
  readonly socket: NodeNet.Socket;
  readonly taken: Deferred.Deferred<void>;
}
interface Listener {
  readonly uid: number;
  readonly waiting: Queue.Queue<Waiting, ComputeFailure>;
}

const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
const LOOPBACK = "0100007F";
const LOOPBACK_6 = "00000000000000000000000001000000";
const MAPPED = "0000000000000000FFFF0000";
/** As the kernel's tables write them. A program can also reach IPv4 through an IPv6 socket. */
const addresses = (address: string) =>
  address === "::1" ? [LOOPBACK_6] : [LOOPBACK, MAPPED + LOOPBACK];

/** Each row is `sl local remote st queues timer retransmits uid timeout inode`. */
async function socketTable() {
  const tables = await Promise.all(
    ["/proc/net/tcp", "/proc/net/tcp6"].map((path) =>
      NodeFSP.readFile(path, "utf8").catch(() => ""),
    ),
  );
  return tables.flatMap((table) => table.split("\n")).map((line) => line.trim().split(/\s+/));
}

const ANY_6 = "0".repeat(32);
/** Where a program can listen to get a connection to a host. The kernel takes the first there is. */
const PLACES = {
  "127.0.0.1": [LOOPBACK, "00000000", MAPPED + LOOPBACK, `${MAPPED}00000000`, ANY_6],
  "::1": [LOOPBACK_6, ANY_6],
};

/** Whose program answers at a port. Another account can have the same number on the other host. */
export async function listenerOf(host: keyof typeof PLACES, port: number) {
  const listening = (await socketTable()).filter(([, , , state]) => state === "0A");
  for (const place of PLACES[host]) {
    const row = listening.find(([, local]) => local === `${place}:${hexPort(port)}`);
    if (row) return Number(row[7]);
  }
  return null;
}

/** Who opened the other end of a connection on `localhost`. A closed one belongs to nobody. */
async function ownerOf(socket: NodeNet.Socket) {
  const { remoteAddress, remotePort = 0, localAddress = "", localPort = 0 } = socket;
  // Another address of the sandbox can have the same port number as somebody else's connection.
  if (remoteAddress !== localAddress) return null;
  const ends = addresses(localAddress).map(
    (address) => `${address}:${hexPort(remotePort)} ${address}:${hexPort(localPort)}`,
  );
  const row = (await socketTable()).find(([, from, to]) => ends.includes(`${from} ${to}`));
  // Without an inode it is closed.
  const [, , , , , , , uid, , inode] = row ?? [];
  return uid === undefined || inode === "0" ? null : Number(uid);
}

/** False when another program has the port. */
const bind = (host: string, port: number, onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server | boolean>((resume) => {
      const server = NodeNet.createServer({ allowHalfOpen: true, noDelay: true }, onConnection);
      server.once("error", (error: NodeJS.ErrnoException) =>
        // A sandbox can be without IPv6.
        resume(Effect.succeed(error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT")),
      );
      server.listen({ host, port }, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.sync(() => typeof server !== "boolean" && server.close()),
  );

export function makeListeners() {
  const listeners = new Map<number, Listener>();

  const listen = (port: number, uid: number): Bytes =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (listeners.has(port)) return answered(false);
        const arrived = yield* Queue.dropping<NodeNet.Socket>(MOST_WAITING);
        const waiting = yield* Queue.make<Waiting, ComputeFailure>();
        listeners.set(port, { uid, waiting });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            listeners.delete(port);
            for (const { socket } of yield* Queue.clear(waiting).pipe(
              Effect.orElseSucceed(() => []),
            ))
              socket.resetAndDestroy();
            yield* Queue.fail(waiting, failure("unavailable", "channel"));
          }),
        );
        const admit = Effect.fnUntraced(function* (socket: NodeNet.Socket) {
          if ((yield* Effect.promise(() => ownerOf(socket))) !== uid) {
            socket.resetAndDestroy();
            return;
          }
          const taken = yield* Deferred.make<void>();
          yield* Queue.offer(waiting, { socket, taken });
          yield* Deferred.await(taken).pipe(
            Effect.timeoutOrElse({
              duration: FETCHED_WITHIN,
              orElse: () => Effect.sync(() => socket.resetAndDestroy()),
            }),
          );
        });
        yield* Stream.fromQueue(arrived).pipe(
          Stream.mapEffect(admit, { concurrency: MOST_WAITING }),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const servers = yield* Effect.forEach(HOSTS, (host) =>
          bind(host, port, (socket) => {
            socket.on("error", () => {});
            if (!Queue.offerUnsafe(arrived, socket)) socket.resetAndDestroy();
          }),
        );
        if (servers.includes(false)) return answered(false);
        // Something now and then, or a relay takes the call for a dead one.
        return Stream.fromEffectSchedule(
          Effect.succeed(Uint8Array.of(1)),
          Schedule.spaced("1 minute"),
        );
      }),
    );

  const next = Effect.fnUntraced(function* ({ waiting }: Listener) {
    while (true) {
      const { socket, taken } = yield* Queue.take(waiting);
      if (socket.destroyed) continue;
      yield* Deferred.succeed(taken, undefined);
      return socket;
    }
  });

  const accept = (port: number, uid: number, outgoing: Bytes): Bytes => {
    const listener = listeners.get(port);
    if (listener?.uid !== uid) return Stream.fail(failure("not_found", "job"));
    return Stream.unwrap(
      Effect.map(Effect.forkScoped(carry(next(listener), outgoing)), (connection) =>
        stillWaiting.pipe(
          Stream.interruptWhen(Fiber.await(connection)),
          Stream.concat(Stream.unwrap(Fiber.join(connection))),
        ),
      ),
    );
  };

  return { listen, accept };
}
