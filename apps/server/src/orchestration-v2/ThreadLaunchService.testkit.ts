import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ThreadLaunchService } from "./ThreadLaunchService.ts";

const unexpected = () => Effect.die("unexpected launch call");

/** Launches on a server without sandboxes, with only the given methods besides. */
export const layerOnMachine = (methods: Partial<ThreadLaunchService["Service"]> = {}) =>
  Layer.succeed(ThreadLaunchService, {
    launch: unexpected,
    checkWorktreeBase: unexpected,
    isNonGitProject: unexpected,
    childWorktreeRepositories: unexpected,
    resolveClientWorkspaceStrategy: unexpected,
    retryPreparation: unexpected,
    prepareRun: unexpected,
    placeOf: () => Effect.succeed({ place: "machine" }),
    checkRun: () => Effect.void,
    checkMove: unexpected,
    projectProblem: unexpected,
    threadStart: () => Effect.succeed(null),
    startMachines: unexpected,
    chooseMachine: unexpected,
    returnToMachine: unexpected,
    ...methods,
  });
