import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { createThreadFamilyAtoms, ThreadFamilyRead } from "./threadFamilies.ts";
import { threadFamilyRead } from "./threadFamilies.ts";
import type { AgentTree } from "./threadRelationships.ts";
import type { AgentLineageNode } from "./threadShell.ts";

/**
 * Loads the agents shells leave out of a thread's tree on every machine: a family read covers one
 * environment, so each agent that runs in another one brings its own.
 */
export function createAgentTreeFamilyAtoms(input: {
  readonly families: Pick<
    ReturnType<typeof createThreadFamilyAtoms>,
    "familyAtom" | "mount" | "refresh"
  >;
  readonly agentTreeAtom: (ref: ScopedThreadRef) => Atom.Atom<AgentTree<AgentLineageNode> | null>;
}) {
  const familyKeysAtom = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<string> => {
      const keys = new Set([key]);
      const visit = (tree: AgentTree<AgentLineageNode>, parentEnvironmentId: EnvironmentId) => {
        const { node } = tree;
        // An unreachable environment answers no read; its rows stay as last seen.
        if (node !== null && node.environmentId !== parentEnvironmentId && !node.unreachable) {
          keys.add(node.key);
        }
        for (const child of tree.children) visit(child, node?.environmentId ?? parentEnvironmentId);
      };
      const ref = parseThreadKey(key);
      const tree = get(input.agentTreeAtom(ref));
      if (tree !== null) visit(tree, ref.environmentId);
      return [...keys];
    }).pipe(
      Atom.withEquality(arrayElementsEqual<string>),
      Atom.withLabel(`agent-tree-family-keys:${key}`),
    ),
  );

  const mountAtom = Atom.family((id: string) => {
    const [key] = JSON.parse(id) as [string, string];
    return Atom.make((get) => {
      const releases = new Map<string, () => void>();
      const keysAtom = familyKeysAtom(key);
      let syncing = false;
      // A mounted family can bring in an agent on yet another machine, so this repeats until the
      // tree names no new one.
      const sync = () => {
        if (syncing) return;
        syncing = true;
        for (;;) {
          const keys = get.registry.get(keysAtom);
          for (const [familyKey, release] of releases) {
            if (keys.includes(familyKey)) continue;
            releases.delete(familyKey);
            release();
          }
          const added = keys.filter((familyKey) => !releases.has(familyKey));
          if (added.length === 0) break;
          for (const familyKey of added) {
            const ref = parseThreadKey(familyKey);
            releases.set(
              familyKey,
              input.families.mount(get.registry, ref.environmentId, ref.threadId),
            );
          }
        }
        syncing = false;
      };
      get.subscribe(keysAtom, sync, { immediate: true });
      get.addFinalizer(() => {
        syncing = true;
        for (const release of releases.values()) release();
      });
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`agent-tree-family-mount:${id}`));
  });

  const readAtom = Atom.family((key: string) =>
    Atom.make((get): ThreadFamilyRead => {
      let pending = false;
      for (const familyKey of get(familyKeysAtom(key))) {
        const ref = parseThreadKey(familyKey);
        const read = threadFamilyRead(
          get(input.families.familyAtom(ref.environmentId, ref.threadId)),
        );
        if (read === "failed") return "failed";
        if (read === "pending") pending = true;
      }
      return pending ? "pending" : "settled";
    }).pipe(Atom.withLabel(`agent-tree-family-read:${key}`)),
  );

  return {
    /** Keeps every family of the tree loaded while it has a subscriber. Each surface has a scope. */
    mountAtom: (ref: ScopedThreadRef, scope: string) =>
      mountAtom(JSON.stringify([threadKey(ref), scope])),
    /** Failed as soon as one machine's read did, so the tree can say it is incomplete. */
    readAtom: (ref: ScopedThreadRef) => readAtom(threadKey(ref)),
    /** Reads the families again whose last read failed. */
    retry: (registry: AtomRegistry.AtomRegistry, ref: ScopedThreadRef) => {
      for (const familyKey of registry.get(familyKeysAtom(threadKey(ref)))) {
        const { environmentId, threadId } = parseThreadKey(familyKey);
        const read = threadFamilyRead(
          registry.get(input.families.familyAtom(environmentId, threadId)),
        );
        if (read === "failed") input.families.refresh(registry, environmentId, threadId);
      }
    },
  };
}
