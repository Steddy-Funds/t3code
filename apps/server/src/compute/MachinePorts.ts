import type {
  ComputeBinding,
  ComputeFailure,
  ComputeClosePortInput,
  ComputeOpenPort,
  ComputeOpenPortInput,
  ComputeTargetRef,
  ComputeWorkerCommand,
  ComputeWorkerRequest,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { ComputeActor } from "./ComputePorts.ts";
import {
  failure,
  openThread,
  operationId,
  publicResult,
  readBinding,
  ref,
  sameTarget,
} from "./Core.ts";
import { joinConnections } from "./JoinedConnections.ts";
import { machineRight } from "./MachineRight.ts";
import { channel, type ControllerPorts } from "./Routing.ts";
import { checkBound, isGone } from "./WorkspaceAccess.ts";
import { isOpened } from "./worker/Sockets.ts";

const DAY = 24 * 60 * 60_000;
/** Calls that wait in the sandbox for the next connection, so that some at once don't queue. */
const WAITING = 4;
const MOST_CONNECTIONS = 64;
const recheck = Schedule.spaced("5 seconds");

/** Keeps the number in the sandbox for this account, also once closed, until the thread leaves. */
interface Held {
  view: ComputeOpenPort;
  readonly bindingRevision: number;
  readonly holding: Fiber.Fiber<void>;
  /** Absent once the port is closed. */
  carrying?: Fiber.Fiber<void>;
}

/** The folder that names the account a thread's commands run as. */
const homeOf = ({ roots }: Pick<ComputeBinding, "roots">) =>
  roots[0]?.split("/").slice(0, 3).join("/");

export function machinePorts(ports: ControllerPorts) {
  const { store, policy } = ports;
  /** By the thread and the port in its sandbox. They end with this server. */
  const held = new Map<string, Held>();
  const opening = new Set<string>();
  const keyOf = ({ threadId, localPort }: ComputeClosePortInput) => `${localPort} ${threadId}`;

  const rightTo = (
    actor: ComputeActor,
    input: { readonly threadId: ThreadId; readonly machine: string },
    { roots }: ComputeBinding,
  ) =>
    // It uses no folder, but the call has to name one.
    machineRight(ports, actor, input, { name: "port", roots, covers: () => true, lastsMs: DAY });

  /** Whoever works as the same account reaches the port too, so each needs the right. */
  const checkSharers = Effect.fn("ComputeController.checkPortSharers")(function* (
    binding: ComputeBinding,
    machine: string,
  ) {
    for (const { value } of yield* store.bindings.forTarget(binding.target.targetId)) {
      const { threadId, binding: other } = value;
      if (
        !other ||
        threadId === binding.threadId ||
        !sameTarget(other.target, binding.target) ||
        homeOf(other) !== homeOf(binding)
      )
        continue;
      const works =
        (yield* policy.inTurn(threadId)) || (yield* store.jobs.forThread(threadId)).length > 0;
      if (works)
        yield* rightTo({ kind: "thread", threadId }, { threadId, machine }, other).pipe(
          Effect.mapError((error) =>
            error._tag === "ComputeFailure" && error.code === "denied"
              ? failure("denied", "workspace")
              : error,
          ),
        );
    }
  });

  const openPort = Effect.fn("ComputeService.openPort")(function* (
    actor: ComputeActor,
    input: ComputeOpenPortInput,
  ) {
    const { threadId, bindingRevision, machine, host, port } = input;
    const localPort = input.localPort ?? port;
    if (localPort < 1024) return yield* failure("invalid_request", "job");
    const key = keyOf({ threadId, localPort });

    const check = Effect.fn("ComputeController.checkPort")(function* () {
      const authority = yield* policy.resolve(actor, threadId);
      const binding = yield* checkBound(ports, authority, bindingRevision);
      const right = yield* rightTo(actor, input, binding);
      yield* checkSharers(binding, machine);
      return { authority, binding, right };
    }, publicResult);
    type Checked = Effect.Success<ReturnType<typeof check>>;

    const request = (
      { authority, binding: { workspaceId, roots } }: Checked,
      target: ComputeTargetRef,
      command: ComputeWorkerCommand,
    ): ComputeWorkerRequest => ({
      version: 1,
      operationId: operationId(),
      target: ref(target),
      command,
      context: {
        threadId,
        workspaceId,
        bindingRevision,
        policyRevision: authority.policyRevision,
        roots,
      },
    });
    const onMachine = (checked: Checked, outgoing: Stream.Stream<Uint8Array>) =>
      checked.right.channel.tunnel(
        request(checked, checked.right.target, { kind: "connect", port, ...(host && { host }) }),
        outgoing,
      );
    const inSandbox = (
      command: Extract<ComputeWorkerCommand, { kind: "listen" | "accept" }>,
      outgoing: Stream.Stream<Uint8Array>,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const checked = yield* check();
          const { target } = checked.binding;
          const sandbox = yield* channel(ports, checked.authority, target, operationId());
          return sandbox.tunnel(request(checked, target, command), outgoing);
        }),
      );

    /** Ends when the thread leaves its sandbox, and the port with it. */
    const hold = Effect.fn("ComputeController.holdPort")(function* (view: ComputeOpenPort) {
      const listening = yield* Deferred.make<boolean, ComputeFailure>();
      const listen = inSandbox({ kind: "listen", port: localPort }, Stream.empty).pipe(
        Stream.runForEach((chunk) => Deferred.succeed(listening, isOpened(chunk))),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Deferred.succeed(listening, false)
            : Deferred.failCause(listening, exit.cause),
        ),
        Effect.ignore,
      );
      const left = Effect.gen(function* () {
        yield* openThread(store, threadId);
        const { binding } = (yield* readBinding(store, threadId, bindingRevision)).status;
        if (!binding || (yield* isGone(store, binding))) return yield* failure("stale_binding");
      }).pipe(Effect.repeat(recheck));
      const holding: Fiber.Fiber<void> = yield* listen.pipe(
        Effect.repeat(recheck),
        Effect.raceFirst(left),
        Effect.ignore,
        Effect.ensuring(
          Effect.suspend(() => {
            const mine = held.get(key);
            if (mine?.holding !== holding) return Effect.void;
            held.delete(key);
            return mine.carrying ? Fiber.interrupt(mine.carrying) : Effect.void;
          }),
        ),
        Effect.forkDetach,
      );
      const open = yield* Deferred.await(listening).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && exit.value ? Effect.void : Fiber.interrupt(holding),
        ),
      );
      if (!open) return yield* failure("busy", "job");
      const entry: Held = { view, bindingRevision, holding };
      held.set(key, entry);
      return entry;
    });

    const carry = Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const slots = yield* Semaphore.make(MOST_CONNECTIONS);
      /** Ends once there is a connection, which goes on by itself. */
      const next = Effect.gen(function* () {
        const accepted = yield* Deferred.make<boolean>();
        yield* joinConnections(
          (outgoing) => inSandbox({ kind: "accept", port: localPort }, outgoing),
          (outgoing) =>
            Stream.unwrap(
              Deferred.succeed(accepted, true).pipe(
                Effect.andThen(check()),
                Effect.map((live) => onMachine(live, outgoing)),
              ),
            ),
        ).pipe(
          Effect.ensuring(Deferred.succeed(accepted, false)),
          Effect.ignore,
          slots.withPermit,
          Effect.forkIn(scope),
        );
        // The sandbox can be out of reach for a while.
        if (!(yield* Deferred.await(accepted))) yield* Effect.sleep("2 seconds");
      });
      yield* Effect.all(
        Array.from({ length: WAITING }, () => Effect.forever(next)),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(
      Effect.raceFirst(
        check().pipe(
          // A machine that is away for a moment says nothing about the right to it.
          Effect.catchIf(
            ({ code }) => code === "unavailable",
            () => Effect.void,
          ),
          Effect.repeat(recheck),
        ),
      ),
      Effect.scoped,
      Effect.ignore,
    );

    const open = Effect.gen(function* () {
      const checked = yield* check();
      const view: ComputeOpenPort = {
        localPort,
        machine: checked.right.target.name,
        ...(host && { host }),
        port,
      };
      const before = held.get(key);
      const kept = before?.bindingRevision === bindingRevision ? before : undefined;
      if (kept?.carrying) {
        const { machine: name, host: at, port: to } = kept.view;
        if (name !== view.machine || at !== host || to !== port)
          return yield* failure("busy", "job");
        return kept.view;
      }
      // From before the thread moved to another sandbox.
      if (before && !kept) yield* Fiber.interrupt(before.holding);
      const answer = yield* onMachine(checked, Stream.empty).pipe(
        Stream.runHead,
        Effect.timeoutOption("30 seconds"),
        Effect.mapError((error) =>
          error.code === "unavailable" ? failure("unavailable", "link") : error,
        ),
      );
      if (Option.isNone(answer)) return yield* failure("unavailable", "link");
      if (!Option.exists(answer.value, isOpened)) return yield* failure("unavailable", "job");
      const entry = kept ?? (yield* hold(view));
      entry.view = view;
      const carrying = yield* carry.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (entry.carrying === carrying) delete entry.carrying;
          }),
        ),
        Effect.forkDetach,
      );
      entry.carrying = carrying;
      return view;
    });
    if (opening.has(key)) return yield* failure("busy", "job");
    opening.add(key);
    return yield* open.pipe(Effect.ensuring(Effect.sync(() => opening.delete(key))));
  }, publicResult);

  const closePort = Effect.fn("ComputeService.closePort")(function* (
    actor: ComputeActor,
    input: ComputeClosePortInput,
  ) {
    yield* policy.resolve(actor, input.threadId);
    const carrying = held.get(keyOf(input))?.carrying;
    if (carrying) yield* Fiber.interrupt(carrying);
  }, publicResult);

  /** The thread's open ports, for its status. */
  const openPorts = (threadId: ThreadId) =>
    [...held].flatMap(([key, { view, carrying }]) =>
      carrying && key === keyOf({ threadId, localPort: view.localPort }) ? [view] : [],
    );

  return { openPort, closePort, openPorts };
}
