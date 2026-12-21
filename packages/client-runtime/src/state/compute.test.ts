import { describe, expect, it } from "@effect/vitest";
import {
  type AuthSessionState,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ComputeBinding,
  ComputeFailure,
  ComputeTargetRef,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  computeActions,
  computeCostMicros,
  createComputeEnvironmentAtoms,
  formatMicros,
} from "./compute.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => session }),
}));
const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthFilesystemReadScope];
const session = Atom.make(
  AsyncResult.success({ authenticated: true, scopes, permissions: scopes } as AuthSessionState),
);

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const target = Schema.decodeSync(ComputeTargetRef)({ targetId: "sandbox", generation: 1 });
const bindInput = { threadId, expectedRevision: 0, target, source: { kind: "worker" } } as const;

const binding = (patch: Partial<ComputeBinding>): ComputeBinding => ({
  ...Schema.decodeSync(ComputeBinding)({
    threadId: "thread",
    revision: 1,
    state: "bound",
    target: { targetId: "sandbox", generation: 1 },
    provider: "sbx",
    environmentId: "env",
    workspaceId: "workspace",
    roots: ["/work"],
    policyRevision: 1,
    snapshotDigest: null,
    skillDigest: null,
  }),
  ...patch,
});

describe("compute requests", () => {
  it.effect("asks again with the same id only while the first outcome is unknown", () =>
    Effect.gen(function* () {
      const sent: string[] = [];
      const answers = [
        Effect.fail(new ComputeFailure({ code: "outcome_unknown" })),
        Effect.fail(new ComputeFailure({ code: "no_capacity" })),
        Effect.succeed({ threadId, revision: 1, binding: binding({}) }),
      ];
      const supervisor = {
        target: { environmentId, label: "Host" },
        session: yield* SubscriptionRef.make(
          Option.some({
            client: {
              [WS_METHODS.computeBind]: ({ clientRequestId }: { clientRequestId: string }) => {
                sent.push(clientRequestId);
                return answers[sent.length - 1];
              },
            },
          } as unknown as RpcSession),
        ),
      } as unknown as EnvironmentSupervisor["Service"];
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (
            _id: EnvironmentId,
            effect: Effect.Effect<unknown, unknown, EnvironmentSupervisor>,
          ) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        } as unknown as EnvironmentRegistry["Service"]),
      );
      let next = 0;
      const compute = createComputeEnvironmentAtoms(runtime, { newId: () => `id-${++next}` });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const bind = compute.bind.run(registry, { environmentId, input: bindInput });

      expect(Cause.squash(yield* bind.pipe(Effect.sandbox, Effect.flip))).toMatchObject({
        code: "outcome_unknown",
      });
      yield* bind.pipe(Effect.flip);
      yield* bind;
      expect(sent).toEqual(["id-1", "id-1", "id-2"]);
    }),
  );
});

describe("what a binding allows", () => {
  const digest = "a".repeat(64);
  it.each([
    ["bound without a snapshot", binding({}), ["unbind", "capture"]],
    [
      "bound with a snapshot",
      binding({ snapshotDigest: digest }),
      ["unbind", "capture", "replace"],
    ],
    [
      "blocked with a snapshot",
      binding({ state: "blocked", snapshotDigest: digest }),
      ["unbind", "replace"],
    ],
    ["still moving", binding({ state: "replacing", snapshotDigest: digest }), ["unbind"]],
  ])("%s", (_name, value, actions) => {
    expect([...computeActions(value)]).toEqual(actions);
  });
});

it("never shows a small price as free, and rounds a stay up as the server charges it", () => {
  expect(formatMicros(400)).toContain("0.0004");
  expect(formatMicros(0)).toContain("0.00");
  expect(computeCostMicros(1_000_000, 1)).toBe(278);
});
