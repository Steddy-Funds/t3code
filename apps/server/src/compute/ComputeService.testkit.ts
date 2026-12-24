import {
  type ComputeBinding,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ComputeService } from "./ComputeService.ts";
import * as ComputeStore from "./ComputeStore.ts";
import { failure } from "./Core.ts";

// Fresh, or a test's own database and store would be shared with these.
export const layerEmptyStore = Layer.fresh(
  ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
);

export const sandboxBinding = (threadId: ThreadId): ComputeBinding => ({
  threadId,
  workspaceId: ComputeWorkspaceId.make("workspace"),
  target: { targetId: ComputeTargetId.make("target"), generation: 1 },
  roots: ["/work"],
  revision: 1,
  state: "bound",
  provider: "sbx",
  environmentId: EnvironmentId.make("main"),
  policyRevision: 1,
  skillDigest: null,
  snapshotDigest: null,
});

const unexpected = () => Effect.die("unexpected compute call");
const unexpectedStream = () => Stream.die("unexpected compute call");
const unexpectedTransport = () => {
  throw new Error("unexpected compute call");
};
const untouched: ComputeService["Service"] = {
  binding: unexpected,
  bound: unexpected,
  working: unexpected,
  outwait: unexpected,
  onBindingChange: unexpected,
  authority: unexpected,
  authorized: unexpected,
  savedValues: unexpected,
  hideSavedValues: unexpected,
  machines: unexpected,
  machineRequest: unexpected,
  startMachines: unexpected,
  startAccessProblem: () => null,
  startRequest: unexpected,
  isThisMachine: () => false,
  deploy: unexpected,
  session: unexpected,
  returned: unexpected,
  attach: unexpected,
  list: unexpected,
  advise: unexpected,
  place: unexpected,
  bind: unexpected,
  unbind: unexpected,
  grant: unexpected,
  grants: unexpected,
  revoke: unexpected,
  setBudget: unexpected,
  configureAdapter: unexpected,
  subscribeProviders: unexpectedStream,
  testProvider: unexpected,
  saveProvider: unexpected,
  setUpProvider: unexpected,
  cancelSetUp: unexpected,
  removeProvider: unexpected,
  orderProviders: unexpected,
  allowLink: unexpected,
  lender: { transport: unexpectedTransport, older: unexpectedTransport, lent: unexpected },
  inventory: unexpected,
  subscribeInventory: unexpectedStream,
  subscribeSandboxes: unexpectedStream,
  create: unexpected,
  lease: unexpected,
  release: unexpected,
  stop: unexpected,
  stopSandbox: unexpected,
  dispatch: unexpected,
  job: unexpected,
  jobOutput: unexpected,
  cancel: unexpected,
  terminal: unexpected,
  jobEvents: unexpectedStream,
  service: unexpected,
  tunnel: unexpectedStream,
  connect: unexpectedStream,
  capture: unexpected,
  commits: unexpected,
  bringCommits: unexpected,
  files: unexpected,
  file: unexpected,
  changes: unexpected,
  searchFiles: unexpected,
  commitChanges: unexpected,
  returnToMachine: unexpected,
  bringChildWork: unexpected,
  readToPublish: unexpected,
  bringOffloadWork: unexpected,
  snapshot: unexpected,
  offload: unexpected,
  replace: unexpected,
  move: unexpected,
  switchTo: unexpected,
  applySwitch: unexpected,
  wantOwnSandbox: unexpected,
  maySwitch: unexpected,
  stranded: unexpected,
  childrenAtWork: unexpected,
  atWorkIn: unexpected,
  ownWorktree: unexpected,
  hasDocker: unexpected,
  returning: unexpected,
  elsewherePlaces: unexpected,
  elsewherePlace: unexpected,
  startElsewhere: unexpected,
  elsewhereJob: unexpected,
  elsewhereCutOff: unexpected,
  clearElsewhere: unexpected,
  settled: unexpected,
  turnStopped: unexpected,
  parentFiles: unexpected,
  thisMachine: Effect.succeed("Workshop"),
  startPlace: unexpected,
  startProblem: unexpected,
  startFailed: unexpected,
  linkState: unexpected,
  startSandbox: unexpected,
  dropSandbox: unexpected,
  run: unexpected,
  runs: unexpected,
  runRequest: unexpected,
  runSource: unexpected,
  openRunFile: unexpected,
  runFile: unexpected,
  keptSince: () => Effect.succeed([]),
  readKept: unexpected,
  keptHere: () => Effect.succeed(null),
};

/** A compute service with only the given methods, for tests of what calls it. */
export const layerStub = (methods: Partial<ComputeService["Service"]>) =>
  Layer.succeed(ComputeService, { ...untouched, ...methods });

/** A server where only the given threads count as bound to a sandbox. */
export const layerBound = (sandboxed: ReadonlySet<ThreadId>) =>
  Layer.merge(
    layerStub({
      binding: (_, { threadId }) => Effect.succeed({ threadId, revision: 0, binding: null }),
      session: () => Effect.succeed(null),
      service: () => Effect.succeed(null),
      bound: (threadId) => Effect.sync(() => sandboxed.has(threadId)),
      settled: () => Effect.void,
      applySwitch: () => Effect.succeed(null),
      returning: () => Effect.succeed(false),
      returned: () => Effect.succeed({ machine: "Workshop" }),
      turnStopped: () => Effect.void,
      hasDocker: () => Effect.succeed(false),
      working: () => Effect.succeed(false),
      bringChildWork: () => Effect.succeed(null),
      onBindingChange: () => Effect.void,
      startPlace: () => Effect.succeed(null),
      linkState: () => Effect.succeed("not_allowed"),
      authority: () => Effect.fail(failure("denied")),
    }),
    layerEmptyStore,
  );

export const layerUnbound = layerBound(new Set());
