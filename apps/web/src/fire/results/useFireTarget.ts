import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  resolveLinkedThreadOpen,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId, FireDelivery, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { requestThreadMessageJump } from "~/components/chat/threadMessageJump";
import { linkedThreadRouteParams } from "~/linkedThreadSurface";
import { useEnvironment } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { buildThreadRouteParams } from "~/threadRoutes";

export function useFireTarget(
  viaEnvironmentId: EnvironmentId,
  target: ScopedThreadRef | FireDelivery["to"],
) {
  const navigate = useNavigate();
  const gt = useGT();
  const { environmentId, threadId } = target;
  const remote = viaEnvironmentId !== environmentId;
  const own = useEnvironment(remote ? environmentId : null);
  const connected = own?.connection.phase === "connected";
  const links = useLinkedEnvironments(
    remote && !connected ? viaEnvironmentId : null,
    environmentId,
  );
  const ref = { environmentId, threadId };
  const mode = resolveLinkedThreadOpen({
    environmentId,
    viaEnvironmentId,
    own: own ? { connected } : undefined,
    linked: links.has(environmentId),
  });
  const linked: LinkedThreadTarget | null =
    mode === "direct"
      ? null
      : {
          ...ref,
          viaEnvironmentId,
          title: "title" in target ? target.title : null,
          label: links.get(environmentId) ?? own?.label ?? gt`Linked machine`,
        };

  const open = () => {
    if ("messageId" in target) requestThreadMessageJump(scopedThreadKey(ref), target.messageId);
    return linked
      ? navigate({
          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          params: linkedThreadRouteParams(linked),
        })
      : navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  return { ref, linked, open };
}
