import type { MailRouteRefusal } from "@t3tools/contracts";
import * as Layer from "effect/Layer";

import type { McpClientSession } from "../auth/EnvironmentAuth.ts";

export const mailLinkRefusal = ({
  peerLink,
  access,
}: Pick<McpClientSession, "peerLink" | "access">): MailRouteRefusal["refused"] | null => {
  if (!peerLink) return "not_a_link";
  return access === "read-only" ? "link_read_only" : null;
};

export const layer = Layer.empty;
