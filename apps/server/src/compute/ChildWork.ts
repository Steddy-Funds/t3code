import type { ComputeCaptureInput, ComputeWorkspaceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import { lastSave } from "./Bindings.ts";
import type { commitsOut } from "./Commits.ts";
import type { ComputeActor, ComputeChildWork, ComputeChildWorkInput } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure, operationId, publicResult, readBinding, taskParent } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { hideSavedValues } from "./SavedValues.ts";
import { ownToolsStay, problemText, undoneText } from "./workspace/Commits.ts";
import { checkBound, isGone, workspaceAccess } from "./WorkspaceAccess.ts";

type Out = ReturnType<typeof commitsOut>;

export const childWork = (
  ports: ControllerPorts,
  {
    lockOf,
    capture,
    bringCommits,
    readCommits,
  }: Pick<Out, "bringCommits" | "readCommits"> & {
    readonly lockOf: (id: ComputeWorkspaceId) => Semaphore.Semaphore;
    readonly capture: ComputeService["Service"]["capture"];
  },
) =>
  Effect.fn("ComputeService.bringChildWork")(function* (
    actor: ComputeActor,
    { threadId, childThreadId, uncommitted = false }: ComputeChildWorkInput,
  ): Effect.fn.Return<ComputeChildWork | null, Effect.Error<ReturnType<Out["readCommits"]>>> {
    const { store, policy, workspaces } = ports;
    const child = (yield* readBinding(store, childThreadId)).status;
    const parent = (yield* readBinding(store, threadId)).status;
    if (!child.binding || child.binding.workspaceId === parent.binding?.workspaceId) return null;
    const authority = yield* policy.resolve(actor, threadId);
    if ((yield* taskParent(store, childThreadId)) !== threadId) return yield* failure("not_found");

    const itself = { kind: "t3", threadId: childThreadId } as const;
    const bound: Pick<ComputeCaptureInput, "threadId" | "bindingRevision"> = {
      threadId: childThreadId,
      bindingRevision: child.revision,
    };
    // Only a snapshot tells the child's own changes from those its sandbox started with.
    let fresh = false;
    if (!(yield* isGone(store, child.binding)))
      fresh = yield* capture(itself, { ...bound, clientRequestId: operationId() }).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => !uncommitted || error.code === "unavailable",
          () => Effect.succeed(false),
        ),
      );
    const wanted = { ...bound, orSaved: true, saved: fresh || uncommitted, uncommitted };
    const last = yield* lastSave(store, child);
    const hide = hideSavedValues(yield* workspaces.savedValues(threadId));
    const result = (
      read: Effect.Success<ReturnType<Out["readCommits"]>>,
      branch: string | null,
    ) => {
      const found = hide.commits(read);
      const { leftOut, undone } = found;
      const tools = leftOut?.files.flatMap((file) => (file.projectSkill ? [file.path] : []));
      const [problem] = found.problems;
      // A folder that was deleted had nothing newer.
      const old =
        !fresh && child.binding?.emptiedAtMs === undefined && found.savedAtMs !== undefined && last;
      const notes = [
        old &&
          `The child's sandbox has ended or does not answer, so this is what T3 last saved of it, at ${DateTime.formatIso(DateTime.makeUnsafe(old.atMs))}. What it changed after that is not in it.`,
        undone && undoneText(undone),
        uncommitted &&
          tools?.length &&
          `Not included: ${tools.slice(0, 50).join(", ")}. ${ownToolsStay}`,
      ].filter(Boolean);
      return {
        ...(branch && { branch: hide.text(branch) }),
        ...(found.uncommitted && { uncommitted: found.uncommitted }),
        ...(problem && {
          problem: `The child has to change this before its commits can come: ${problemText(problem, found)}`,
        }),
        ...(notes.length > 0 && { note: notes.join(" ") }),
      };
    };
    if (!parent.binding) {
      const found = yield* bringCommits(itself, { ...wanted, push: false });
      return result(found, found.applied ? found.branch : null);
    }
    const own = (yield* workspaces.branchName(childThreadId)).replace(/^t3\//, "t3-child/");
    const found = yield* readCommits(itself, { ...wanted, own, apply: false, packed: true });
    const { head, pack } = found;
    if (!pack) return result(found, null);
    const binding = yield* checkBound(ports, authority, parent.revision);
    const access = workspaceAccess(ports, actor, authority, binding, "bind");
    // A capture there would clear what is only half sent.
    const branch = yield* lockOf(binding.workspaceId).withPermit(
      workspaces.receive(access, { branch: own, head, pack }),
    );
    return result(found, branch);
  }, publicResult);
