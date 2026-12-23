import type {
  ComputeBinding,
  ComputeFailure,
  ComputeClosePortInput,
  ComputeOpenPort,
  ComputeOpenPortInput,
  ComputeTargetRef,
  ComputeWorkerCommand,
  ComputeWorkerRequest,
  EnvironmentId,
  MessageId,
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
  sandboxScope,
} from "./Core.ts";
import { joinConnections } from "./JoinedConnections.ts";
import { machineRight } from "./MachineRight.ts";
import { channel, type ControllerPorts } from "./Routing.ts";
import { checkBound, isGone } from "./WorkspaceAccess.ts";
import { isOpened } from "./worker/Sockets.ts";

/** Calls that wait in the sandbox for the next connection, so that some at once don't queue. */
const WAITING = 4;
const MOST_CONNECTIONS = 64;
/** Of one thread. Each keeps some calls open and is checked again every few seconds. */
const MOST_PORTS = 8;
const recheck = Schedule.spaced("5 seconds");
/**
 * About 90 seconds. After a break between two servers the other one keeps the old call, and the
 * number with it, until its next byte fails to arrive. It sends one every minute.
 */
const MOST_REFUSALS = 18;

/** Keeps the number in the sandbox for this account, also once closed, until the thread leaves. */
interface Held {
  view: ComputeOpenPort;
  environmentId: EnvironmentId;
  readonly binding: ComputeBinding;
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
  /** The places a person closed, with the last message they had written by then. */
  const closedByPerson = new Map<string, MessageId | null>();
  const placeOf = (threadId: ThreadId, environmentId: EnvironmentId, port: number) =>
    `${port} ${environmentId} ${threadId}`;
  const keyOf = ({ threadId, localPort }: ComputeClosePortInput) => `${localPort} ${threadId}`;

  const rightTo = (
    actor: ComputeActor,
    input: { readonly threadId: ThreadId; readonly machine: string },
    { roots }: Pick<ComputeBinding, "roots">,
  ) => machineRight(ports, actor, input, roots);

  /** Whoever works as the same account reaches the port too, so each needs the right. */
  const checkSharers = Effect.fn("ComputeController.checkPortSharers")(function* (
    binding: ComputeBinding,
    machine: string,
  ) {
    const { targetId } = binding.target;
    const sandbox = (yield* store.targets.get(targetId))?.value;
    const bound = (yield* store.bindings.forTarget(targetId)).flatMap(({ value }) =>
      value.binding && value.binding.state !== "blocked" ? [value.binding] : [],
    );
    // A thread that works elsewhere can have a job there too.
    const visiting = yield* Effect.forEach(
      (yield* store.jobs.forTarget(targetId)).filter(
        ({ value }) => value.threadId !== binding.threadId,
      ),
      Effect.fnUntraced(function* ({ value: { threadId, target, workspaceId } }) {
        const workspace = yield* store.workspaces.get(workspaceId);
        if (workspace) return { threadId, target, roots: workspace.value.roots };
        // A command sent there leaves no record of its folder. The right it ran by names it.
        const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId);
        const roots = sandboxScope(authority, target, "exec")?.roots ?? binding.roots;
        return { threadId, target, roots };
      }),
    );
    for (const other of [...bound, ...visiting]) {
      const { threadId } = other;
      if (threadId === binding.threadId || !sameTarget(other.target, binding.target)) continue;
      // Any of them can be root there.
      if (sandbox?.docker || sandbox?.unshared) return yield* failure("busy", "workspace");
      if (homeOf(other) !== homeOf(binding)) continue;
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

  const stopCarrying = Effect.fnUntraced(function* (open: Held, carrying: Fiber.Fiber<void>) {
    yield* Fiber.interrupt(carrying);
    // One that was closed before it began doesn't do this itself.
    if (open.carrying === carrying) delete open.carrying;
  });

  const openPort = Effect.fn("ComputeService.openPort")(function* (
    actor: ComputeActor,
    input: ComputeOpenPortInput,
  ) {
    const { threadId, bindingRevision, port } = input;
    let machine: string = input.machine;
    const localPort = input.localPort ?? port;
    if (localPort < 1024) return yield* failure("invalid_request", "job");
    const key = keyOf({ threadId, localPort });

    const check = Effect.fn("ComputeController.checkPort")(function* (to: string) {
      const authority = yield* policy.resolve(actor, threadId);
      const binding = yield* checkBound(ports, authority, bindingRevision);
      const right = yield* rightTo(actor, { threadId, machine: to }, binding);
      yield* checkSharers(binding, to);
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
        request(checked, checked.right.target, { kind: "machinePort", port }),
        outgoing,
      );
    const inSandbox = (
      command: Extract<ComputeWorkerCommand, { kind: "listen" | "accept" }>,
      outgoing: Stream.Stream<Uint8Array>,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // The number can lead to another machine by now than when it was first held.
          const checked = yield* check(held.get(key)?.environmentId ?? machine);
          const { target } = checked.binding;
          const sandbox = yield* channel(ports, checked.authority, target, operationId());
          return sandbox.tunnel(request(checked, target, command), outgoing);
        }),
      );

    /** Ends when the thread leaves its sandbox, and the port with it. */
    const hold = Effect.fn("ComputeController.holdPort")(function* (
      view: ComputeOpenPort,
      environmentId: EnvironmentId,
      binding: ComputeBinding,
    ) {
      const listening = yield* Deferred.make<boolean, ComputeFailure>();
      const listen = inSandbox({ kind: "listen", port: localPort }, Stream.empty).pipe(
        Stream.map(isOpened),
        Stream.tap((isOpen) => Deferred.succeed(listening, isOpen)),
        Stream.runLast,
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Deferred.succeed(listening, false)
            : Deferred.failCause(listening, exit.cause),
        ),
        Effect.orElseSucceed(() => Option.none<boolean>()),
      );
      const left = Effect.gen(function* () {
        yield* openThread(store, threadId);
        const { binding } = (yield* readBinding(store, threadId, bindingRevision)).status;
        if (!binding || (yield* isGone(store, binding))) return yield* failure("stale_binding");
      }).pipe(Effect.repeat(recheck));
      let refusals = 0;
      const holding: Fiber.Fiber<void> = yield* listen.pipe(
        // Another program can take the number while the sandbox is out of reach.
        Effect.repeat({
          schedule: recheck,
          until: (last) => {
            refusals = Option.contains(last, false) ? refusals + 1 : 0;
            return refusals > MOST_REFUSALS;
          },
        }),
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
      const entry: Held = { view, environmentId, binding, holding };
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
                Effect.andThen(check(machine)),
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
        check(machine).pipe(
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
      const checked = yield* check(machine);
      const { environmentId, name } = checked.right.target;
      // From here on the machine itself: another one can get its name.
      machine = environmentId;
      const view: ComputeOpenPort = { localPort, machine: name, port };
      const before = held.get(key);
      const kept = before?.binding.revision === bindingRevision ? before : undefined;
      if (kept?.carrying) {
        if (kept.environmentId !== environmentId || kept.view.port !== port)
          return yield* failure("busy", "job");
        return kept.view;
      }
      const place = placeOf(threadId, environmentId, port);
      const written = closedByPerson.get(place);
      if (written !== undefined && written === (yield* policy.lastWritten(threadId)))
        return yield* failure("denied", "permission");
      closedByPerson.delete(place);
      const mine = [...new Set([...held.keys(), ...opening])].filter((other) =>
        other.endsWith(` ${threadId}`),
      );
      if (mine.length > MOST_PORTS) return yield* failure("busy", "quota");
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
      const entry = kept ?? (yield* hold(view, environmentId, checked.binding));
      entry.view = view;
      entry.environmentId = environmentId;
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
    const { threadId } = input;
    yield* policy.resolve(actor, threadId);
    const open = held.get(keyOf(input));
    const carrying = open?.carrying;
    if (!carrying) return;
    if (actor.kind === "client")
      closedByPerson.set(
        placeOf(threadId, open.environmentId, open.view.port),
        yield* policy.lastWritten(threadId),
      );
    yield* stopCarrying(open, carrying);
  }, publicResult);

  /** Before a command of another thread starts there: closes the ports it would reach without the right. */
  const closeTo = Effect.fn("ComputeController.closePortsTo")(function* (
    threadId: ThreadId,
    target: ComputeTargetRef,
  ) {
    for (const open of held.values()) {
      const { binding, environmentId, carrying } = open;
      if (carrying && binding.threadId !== threadId && sameTarget(binding.target, target))
        yield* checkSharers(binding, environmentId).pipe(
          Effect.catch(() => stopCarrying(open, carrying)),
        );
    }
  });

  /** The thread's open ports, for its status. */
  const openPorts = (threadId: ThreadId) =>
    [...held].flatMap(([key, { view, carrying }]) =>
      carrying && key === keyOf({ threadId, localPort: view.localPort }) ? [view] : [],
    );

  return { openPort, closePort, closeTo, openPorts };
}
