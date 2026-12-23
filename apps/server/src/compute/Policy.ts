import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  ComputeTargetId,
  WS_METHODS,
  clientRpcRequiredScopes,
  computeRawPermission,
  computeRawPermissions,
  computeSandboxPermission,
  isReadable,
  type ComputeFailure,
  type ComputeGrant,
  type ComputeGrantInput,
  type ComputeGrantScope,
  type ComputeMachine,
  type ComputeOperation,
  type ComputeRawTarget,
  type ComputeRunInput,
  type ComputeTargetRef,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { LINK_CLIENT_NAME_PREFIX, PeerLinks } from "../peer/PeerLinks.ts";
import { AuthSessionRepository } from "../persistence/AuthSessions.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  atWorkIn,
  childrenAtWork,
  effectiveAuthority,
  inTurn,
  isPersons,
  mayEdit,
  ownPrimary,
  readThread,
} from "./Authority.ts";
import type { ComputeActor, ComputeAuthority, ComputePolicyPort } from "./ComputePorts.ts";
import { ComputeStore } from "./ComputeStore.ts";
import {
  admin,
  failure,
  fingerprint,
  isFailure,
  linkOfIssuer,
  publicResult,
  readBinding,
  sameTarget,
  threadRoot,
} from "./Core.ts";
import { sensitiveName } from "./worker/Files.ts";
import { getAdapter, getTarget } from "./Routing.ts";

export class ComputePolicy extends Context.Service<ComputePolicy, ComputePolicyPort>()(
  "t3/compute/Policy/ComputePolicy",
) {}

export const verifyClient = (sessions: AuthSessionRepository["Service"]) =>
  Effect.fn("ComputePolicy.verifyClient")(function* (
    actor: Extract<ComputeActor, { kind: "client" }>,
  ) {
    const found = yield* sessions
      .getById({ sessionId: actor.sessionId })
      .pipe(Effect.mapError(() => failure("unavailable", "storage")));
    if (
      Option.isNone(found) ||
      found.value.revokedAt !== null ||
      DateTime.toEpochMillis(found.value.expiresAt) <= (yield* Clock.currentTimeMillis) ||
      !actor.scopes.every((scope) => found.value.scopes.includes(scope))
    )
      return yield* failure("denied", "permission");
  });

/** What a linked machine is called, or null once its link has ended. */
export const linkName = (sessions: AuthSessionRepository["Service"]) =>
  Effect.fn("ComputePolicy.linkName")(function* (link: string) {
    const session = yield* sessions
      .getById({ sessionId: AuthSessionId.make(link) })
      .pipe(Effect.mapError(() => failure("unavailable", "storage")));
    const now = yield* DateTime.now;
    return Option.match(session, {
      onNone: () => null,
      onSome: ({ client, expiresAt, revokedAt }) =>
        revokedAt || DateTime.isLessThanOrEqualTo(expiresAt, now)
          ? null
          : (client.label?.replace(LINK_CLIENT_NAME_PREFIX, "") ?? link),
    });
  });

export function rawTarget(
  environmentId: EnvironmentId,
  linkId: string,
  name: string,
): ComputeRawTarget {
  return {
    kind: "raw",
    environmentId,
    linkId,
    name,
    targetId: ComputeTargetId.make(`raw:${fingerprint([environmentId, linkId])}`),
    generation: 1,
  };
}

const currentRaw = Effect.fn("ComputePolicy.currentRaw")(function* (
  own: ServerEnvironment["Service"],
  links: PeerLinks["Service"],
  environmentId: EnvironmentId,
) {
  if (environmentId === (yield* own.getEnvironmentId))
    return rawTarget(environmentId, "local", (yield* own.getDescriptor).label);
  if (links.disabled !== undefined || !links.current) return null;
  const current = yield* links
    .current(environmentId)
    .pipe(Effect.mapError(() => failure("unavailable", "link")));
  if (
    !current ||
    current.link.access !== "full-access" ||
    DateTime.toEpochMillis(current.link.expiresAt) <= (yield* Clock.currentTimeMillis)
  )
    return null;
  return rawTarget(environmentId, current.incarnation, current.link.label);
});

/** The grant that allows an operation. `raw` is the target when that is a machine itself. */
export const authorizeOperation = Effect.fn("ComputePolicy.authorize")(function* (
  authority: ComputeAuthority,
  target: ComputeTargetRef,
  operation: ComputeOperation,
) {
  const now = yield* Clock.currentTimeMillis;
  const sandboxPermission = computeSandboxPermission(operation);
  const rawPermission = computeRawPermission(operation);
  for (const grant of authority.grants) {
    const { scope, expiresAtMs, revokedAtMs } = grant;
    if (
      revokedAtMs !== null ||
      expiresAtMs <= now ||
      scope.kind === "create" ||
      !sameTarget(scope.target, target)
    )
      continue;
    if (scope.kind === "sandbox" && scope.operations.includes(sandboxPermission))
      return { grant, roots: scope.roots, raw: null };
    if (
      scope.kind === "raw" &&
      authority.runtimeMode === "full-access" &&
      authority.interactionMode === "default" &&
      rawPermission &&
      computeRawPermissions(scope).includes(rawPermission)
    )
      return { grant, roots: scope.roots, raw: scope.target };
  }
  return yield* failure("denied", "grant");
});

export const validGrantRoot = (root: string) =>
  root.startsWith("/") &&
  !root.includes("\\") &&
  !root.includes("\0") &&
  root
    .split("/")
    .slice(1)
    .every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        ![".codex", ".claude", ".gemini", ".t3", ".ssh", ".aws", ".gnupg", ".git"].includes(
          part.toLowerCase(),
        ),
    );

/** For comparing names: a disk can take another case, or a letter like the long s, for the same. */
export const foldedPath = (path: string) => path.normalize("NFKC").toLowerCase();
/** A machine runs or reads some folders by itself, so files that land there act without a yes. */
export const validDeployFolder = (folder: string) =>
  validGrantRoot(folder) &&
  isReadable(folder) &&
  !foldedPath(folder)
    .split("/")
    .some((part) => sensitiveName(part)) &&
  !/\/library\/launchagents(?:\/|$)/.test(foldedPath(folder));
/** Only the machine knows where that is. */
export const inHome = (folder: string) => folder.startsWith("~/");
/** The same for a folder as an agent names it. */
export const mayNameFolder = (folder: string) =>
  validDeployFolder(inHome(folder) ? folder.slice(1) : folder);

const make = Effect.gen(function* () {
  const store = yield* ComputeStore;
  const threads = yield* ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* AuthSessionRepository;
  const own = yield* ServerEnvironment;
  const links = yield* PeerLinks;
  const { managedPolicy, getSettings } = yield* ServerSettingsService;
  const maxRuntime = managedPolicy?.limits?.maxRuntimeMode;
  const checkSession = verifyClient(sessions);
  const nameOf = linkName(sessions);

  const resolve = Effect.fn("ComputePolicy.resolve")(function* (
    actor: ComputeActor,
    threadId: ThreadId,
  ) {
    if (actor.kind === "client") {
      yield* checkSession(actor);
      if (!actor.scopes.includes(AuthOrchestrationReadScope))
        return yield* failure("denied", "permission");
    }
    if (actor.kind === "scheduled") {
      const owned = yield* sql`SELECT 1 FROM scheduled_tasks WHERE task_id = ${actor.taskId}
        AND thread_id = ${threadId}`.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(() => failure("unavailable", "storage")),
      );
      if (!owned.length) return yield* failure("denied", "permission");
    }
    const authority = yield* effectiveAuthority(store, threads, actor, threadId, maxRuntime);
    const grants: ComputeGrant[] = [];
    for (const grant of authority.grants) {
      if (grant.scope.kind === "raw") {
        const actual = yield* currentRaw(own, links, grant.scope.target.environmentId);
        if (
          !actual ||
          !sameTarget(actual, grant.scope.target) ||
          actual.linkId !== grant.scope.target.linkId
        )
          continue;
      }
      const link = grant.scope.kind === "create" ? linkOfIssuer(grant) : null;
      if (link !== null && (yield* nameOf(link)) === null) continue;
      grants.push(grant);
    }
    return { ...authority, grants };
  });

  const projectSandbox = Effect.fn("ComputePolicy.projectSandbox")(
    function* (threadId: ThreadId) {
      const projectId = (yield* threads.findThread(threadId))?.projectId ?? null;
      const { settings } = resolveProjectSettings(yield* getSettings, projectId);
      return { docker: settings.sandboxDocker, size: settings.sandboxSize };
    },
    Effect.mapError(() => failure("unavailable", "storage")),
  );

  const runRequest = Effect.fn("ComputePolicy.runRequest")(
    function* ({ threadId, runId }: ComputeRunInput) {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const run = runs.find(({ id }) => id === runId);
      const message =
        run &&
        (yield* threads.getMessagesById(threadId, [run.userMessageId])).get(run.userMessageId);
      if (!run || !message) return yield* failure("not_found");
      return {
        text: message.text,
        attachments: message.attachments.length,
        modelSelection: run.modelSelection,
      };
    },
    Effect.mapError((error) => (isFailure(error) ? error : failure("unavailable", "storage"))),
  );

  const projectOf = (threadId: ThreadId) =>
    threads.findThread(threadId).pipe(
      Effect.map((thread) => thread?.projectId ?? null),
      Effect.mapError(() => failure("unavailable", "storage")),
    );

  const isSideChat = (threadId: ThreadId) =>
    threads.findThread(threadId).pipe(
      Effect.map((thread) => thread?.lineage.sideChat === true),
      Effect.mapError(() => failure("unavailable", "storage")),
    );

  const lastWritten = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] }).pipe(
      Effect.map(
        ({ messages }) =>
          messages.findLast(
            ({ createdBy, scheduledTaskId }) =>
              createdBy === "user" && scheduledTaskId === undefined,
          )?.id ?? null,
      ),
      Effect.mapError(() => failure("unavailable", "storage")),
    );

  const rawProblem: ComputePolicyPort["rawProblem"] = ({ runtimeMode, interactionMode }) =>
    runtimeMode !== "full-access" || (maxRuntime && maxRuntime !== "full-access")
      ? { reason: "access_mode" }
      : interactionMode === "default"
        ? null
        : { reason: "interaction_mode" };

  const mayHoldRaw = Effect.fn("ComputePolicy.mayHoldRaw")(function* (
    thread: OrchestrationV2AppThread,
    deploy = false,
  ) {
    const { runtimeMode, interactionMode } = thread;
    return (
      ownPrimary(thread) &&
      (deploy
        ? mayEdit(runtimeMode, interactionMode) && (!maxRuntime || maxRuntime === "full-access")
        : rawProblem(thread) === null) &&
      !(yield* store.delegations.get(thread.id))
    );
  }, publicResult);

  const rawTargets = Effect.gen(function* () {
    const linked =
      links.disabled === undefined
        ? yield* links.names.pipe(Effect.mapError(() => failure("unavailable", "link")))
        : [];
    const targets: ComputeRawTarget[] = [];
    for (const environmentId of [
      yield* own.getEnvironmentId,
      ...linked.map((link) => link.environmentId),
    ]) {
      const target = yield* currentRaw(own, links, environmentId);
      if (target) targets.push(target);
    }
    return targets;
  });

  const machineName = Effect.fn("ComputePolicy.machineName")(function* (
    environmentId: EnvironmentId,
  ) {
    const target = yield* currentRaw(own, links, environmentId);
    if (target) return target.name;
    const link = yield* links
      .get(environmentId)
      .pipe(Effect.mapError(() => failure("unavailable", "link")));
    return Option.isSome(link) ? link.value.label : environmentId;
  });

  const machines = Effect.fn("ComputePolicy.machines")(function* (authority: ComputeAuthority) {
    const thread = yield* readThread(threads, authority.threadId);
    const found = (yield* rawTargets).map((target): ComputeMachine => {
      const [access, ...others] = authority.grants
        .flatMap(({ scope, expiresAtMs }) =>
          scope.kind === "raw" && sameTarget(scope.target, target)
            ? [
                {
                  operations: scope.operations,
                  folders: scope.roots,
                  expiresAtMs,
                  ...(scope.deploy && { deploy: scope.deploy }),
                },
              ]
            : [],
        )
        .toSorted(
          (left, right) =>
            Number("deploy" in left) - Number("deploy" in right) ||
            Number(right.operations.includes("exec")) - Number(left.operations.includes("exec")) ||
            right.expiresAtMs - left.expiresAtMs,
        );
      const alsoDeploysTo = others.flatMap(({ deploy, folders, expiresAtMs }) =>
        deploy ? folders.map((folder) => ({ folder, ...deploy, expiresAtMs })) : [],
      );
      const { environmentId, targetId, generation, name } = target;
      return {
        environmentId,
        name,
        access: access ? { target: { targetId, generation }, ...access } : null,
        ...(alsoDeploysTo.length && { alsoDeploysTo }),
      };
    });
    const mayAsk = yield* mayHoldRaw(thread);
    // The user's limit for agents' tasks on a machine holds however such a thread gets there.
    const held =
      thread.createdBy === "agent" &&
      (yield* getSettings.pipe(
        Effect.map(({ agentTaskMachineMode }) => agentTaskMachineMode !== "full-access"),
        Effect.orElseSucceed(() => true),
      ));
    return {
      mayAsk,
      maySwitch: mayAsk && !held,
      mayAskToDeploy: yield* mayHoldRaw(thread, true),
      machines: found,
      projectId: thread.projectId,
    };
  });

  const grantScope = Effect.fn("ComputePolicy.grantScope")(function* (
    actor: ComputeActor,
    input: ComputeGrantInput,
  ): Effect.fn.Return<ComputeGrantScope, ComputeFailure> {
    const client = yield* admin(actor);
    yield* checkSession(client);
    if (
      !clientRpcRequiredScopes(WS_METHODS.computeGrant, input).every((scope) =>
        client.scopes.includes(scope),
      )
    )
      return yield* failure("denied", "permission");
    const thread = yield* readThread(threads, input.threadId);
    const { scope } = input;
    if (scope.kind === "create") {
      yield* getAdapter(store, scope.adapterId, "create").pipe(publicResult);
      return scope;
    }
    const valid = scope.kind === "raw" && scope.deploy ? validDeployFolder : validGrantRoot;
    if (
      scope.roots &&
      (!scope.roots.every(valid) || new Set(scope.roots).size !== scope.roots.length)
    )
      return yield* failure("denied", "roots");
    if (scope.kind === "sandbox") {
      const target = yield* getTarget(store, scope.target).pipe(publicResult);
      if (target.status === "deleted") return yield* failure("denied", "generation");
      if (scope.roots) return { ...scope, roots: scope.roots };
      const { binding } = (yield* readBinding(store, input.threadId).pipe(publicResult)).status;
      const here = binding && sameTarget(binding.target, scope.target);
      return { ...scope, roots: here ? binding.roots : [threadRoot(input.threadId)] };
    }
    const { deploy, roots, operations } = scope;
    if (!(yield* mayHoldRaw(thread, deploy !== undefined)))
      return yield* failure("denied", "permission");
    const target = yield* currentRaw(own, links, scope.environmentId);
    if (!target) return yield* failure("denied", "link");
    return { kind: "raw", target, roots, operations, ...(deploy && { deploy }) };
  });
  const machineTarget = (environmentId: EnvironmentId) => currentRaw(own, links, environmentId);
  const thisMachine = Effect.map(own.getDescriptor, ({ label }) => label);
  return ComputePolicy.of({
    thisMachine,
    resolve,
    grantScope,
    inTurn: Effect.fn("ComputePolicy.inTurn")((threadId) => inTurn(threads, threadId)),
    childrenAtWork: Effect.fn("ComputePolicy.childrenAtWork")((threadId) =>
      childrenAtWork(store, threads, threadId),
    ),
    projectSandbox,
    runRequest,
    atWorkIn: Effect.fn("ComputePolicy.atWorkIn")((threadId, folder) =>
      atWorkIn(store, threads, threadId, folder),
    ),
    projectOf,
    isSideChat,
    lastWritten,
    isPersons: Effect.fn("ComputePolicy.mayUseKeptStarts")(function* (threadId) {
      const { own } = yield* resolve({ kind: "t3", threadId }, threadId);
      return yield* isPersons(threads, threadId, own);
    }),
    machines,
    rawTargets,
    machineName,
    rawProblem,
    machineTarget,
  });
});

export const layer = Layer.effect(ComputePolicy, make);
