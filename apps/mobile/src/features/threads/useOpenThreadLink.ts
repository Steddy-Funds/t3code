import { RegistryContext } from "@effect/atom-react";
import {
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId, ScopedThreadRef } from "@t3tools/contracts";
import { useContext } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { peerLinkEnvironment, useLinkedEnvironments } from "../../state/peerLinks";
import { environmentIdentitiesAtom, environmentPresentations } from "../../state/presentation";
import { requestThreadMessageJump } from "./threadMessageJump";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/**
 * Opens a thread that a link or chip in `viaEnvironmentId` points at: in place when this app is
 * connected to its environment, else read-only through `viaEnvironmentId`'s link to it.
 */
export function useOpenThreadLink(
  viaEnvironmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
) {
  const registry = useContext(RegistryContext);
  const openThread = useOpenLinkedThread();
  const openLinkedRead = useOpenLinkedThreadRead();
  const linkedEnvironments = useLinkedEnvironments(viaEnvironmentId, wanted);
  return (
    thread: ScopedThreadRef,
    title: string | null = null,
    messageId?: MessageId | undefined,
  ) => {
    if (messageId !== undefined) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.threadId), messageId);
    }
    const openDirect = () =>
      openThread({
        environmentId: String(thread.environmentId),
        threadId: String(thread.threadId),
      });
    const openWithLabel = (label: string | undefined) => {
      const own = registry.get(environmentPresentations.presentationAtom(thread.environmentId));
      if (
        viaEnvironmentId !== null &&
        label !== undefined &&
        resolveLinkedThreadOpen({
          environmentId: thread.environmentId,
          viaEnvironmentId,
          own: own ? { connected: own.connection.phase === "connected" } : undefined,
          linked: true,
        }) === "linked"
      ) {
        openLinkedRead(thread, { viaEnvironmentId, label }, title);
        return;
      }
      openDirect();
    };
    const own = registry.get(environmentPresentations.presentationAtom(thread.environmentId));
    if (
      viaEnvironmentId === null ||
      resolveLinkedThreadOpen({
        environmentId: thread.environmentId,
        viaEnvironmentId,
        own: own ? { connected: own.connection.phase === "connected" } : undefined,
        linked: true,
      }) === "direct"
    ) {
      openDirect();
      return;
    }
    const cachedLabel = linkedEnvironments.get(thread.environmentId);
    if (cachedLabel !== undefined) {
      openWithLabel(cachedLabel);
      return;
    }
    const viaPresentation = registry.get(
      environmentPresentations.presentationAtom(viaEnvironmentId),
    );
    if (!offersLinkedEnvironments(viaPresentation?.serverConfig)) {
      openDirect();
      return;
    }
    void executeAtomQuery(
      registry,
      peerLinkEnvironment.names({ environmentId: viaEnvironmentId, input: {} }),
      { label: "thread link environments", reportFailure: false },
    ).then((result) => {
      const label =
        result._tag === "Success"
          ? linkedEnvironmentNames({
              links: result.value.links,
              environments: registry.get(environmentIdentitiesAtom),
            }).get(thread.environmentId)
          : undefined;
      openWithLabel(label);
    });
  };
}
