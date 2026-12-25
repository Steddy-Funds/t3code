import {
  type EnvironmentId,
  MAX_RECHECKED_REMOTE_AGENTS,
  type OrchestrationV2RecheckRemoteAgentsInput,
  type OrchestrationV2ShellSnapshot,
  type ServerConfig,
} from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { SupervisorConnectionState } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import type { GoneAgents } from "./threadShell.ts";

/**
 * What a client that holds several machines can do for the agents between them: tell a machine that
 * an agent it started elsewhere was deleted there, and try a machine again as soon as another
 * machine's report shows it is back.
 */
export function startRemoteAgentUpkeep(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentShellState, "status">>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  readonly goneAgentsAtom: Atom.Atom<GoneAgents>;
  readonly recheck: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: OrchestrationV2RecheckRemoteAgentsInput;
    },
    unknown,
    unknown
  >;
  readonly retryNow: AtomCommand<EnvironmentId, unknown, unknown>;
}): () => void {
  const { registry } = input;

  // Only what the parent's machine can hear now: a check it missed is due again when it is back.
  const dueChecksAtom = Atom.make(
    (get): GoneAgents =>
      new Map(
        [...get(input.goneAgentsAtom)].filter(
          ([, { parent }]) =>
            get(input.shellStateAtom(parent.environmentId)).status === "live" &&
            get(input.configValueAtom(parent.environmentId))?.shellAgentCounts === true,
        ),
      ),
  ).pipe(Atom.withLabel("remote-agent-checks-due"));
  let asked: ReadonlySet<string> = new Set();
  const stopChecks = registry.subscribe(
    dueChecksAtom,
    (due) => {
      const before = asked;
      asked = new Set(due.keys());
      const byParent = Map.groupBy(
        [...due].filter(([key]) => !before.has(key)),
        ([, { parent }]) => `${parent.environmentId}:${parent.threadId}`,
      );
      for (const checks of byParent.values()) {
        const { environmentId, threadId } = checks[0]![1].parent;
        const agents = checks.map(([, { agent }]) => agent);
        for (let start = 0; start < agents.length; start += MAX_RECHECKED_REMOTE_AGENTS) {
          const some = agents.slice(start, start + MAX_RECHECKED_REMOTE_AGENTS);
          void runAtomCommand(
            registry,
            input.recheck,
            { environmentId, input: { threadId, agents: some } },
            { reportFailure: false },
          );
        }
      }
    },
    { immediate: true },
  );

  // What live machines say about their agents on each other machine.
  const reportsAtom = Atom.make((get): ReadonlyMap<EnvironmentId, string> => {
    const reports = new Map<EnvironmentId, string>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (get(input.shellStateAtom(environmentId)).status !== "live") continue;
      for (const thread of get(input.snapshotAtom(environmentId))?.threads ?? []) {
        for (const agent of thread.remoteAgents ?? []) {
          reports.set(
            agent.environmentId,
            `${reports.get(agent.environmentId) ?? ""}|${thread.id}>${agent.threadId}:${agent.working}`,
          );
        }
      }
    }
    return reports;
  }).pipe(Atom.withLabel("remote-agent-reports"));
  let reported: ReadonlyMap<EnvironmentId, string> = new Map();
  const stopReports = registry.subscribe(
    reportsAtom,
    (reports) => {
      const before = reported;
      reported = reports;
      for (const [environmentId, report] of reports) {
        if (!before.has(environmentId) || before.get(environmentId) === report) continue;
        const state = AsyncResult.value(registry.get(input.connectionStateAtom(environmentId)));
        if (state._tag !== "Some" || state.value.phase !== "backoff") continue;
        void runAtomCommand(registry, input.retryNow, environmentId, { reportFailure: false });
      }
    },
    { immediate: true },
  );

  return () => {
    stopChecks();
    stopReports();
  };
}
