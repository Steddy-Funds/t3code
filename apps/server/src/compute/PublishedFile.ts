import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ComputeActor } from "./ComputePorts.ts";
import { failure, publicResult, readBinding } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { countSavedValues } from "./SavedValues.ts";
import { checkBound, workspaceAccess } from "./WorkspaceAccess.ts";
import { namePolicy } from "./workspace/Policy.ts";

export interface ComputePublishedFileInput {
  readonly threadId: ThreadId;
  readonly path: string;
  readonly maxBytes: number;
}

export const publishedFiles = (ports: ControllerPorts) => ({
  readToPublish: Effect.fn("ComputeService.readToPublish")(function* (
    actor: ComputeActor,
    { threadId, path, maxBytes }: ComputePublishedFileInput,
  ) {
    // The rule for what comes out of a sandbox. The worker applies it to where a link leads, too.
    if (namePolicy(path) === "withheld") return yield* failure("denied", "withheld");
    const authority = yield* ports.policy.resolve(actor, threadId);
    const { status } = yield* readBinding(ports.store, threadId);
    const binding = yield* checkBound(ports, authority, status.revision);
    // Commits leave with this right. Each request also needs the one to read.
    const access = workspaceAccess(ports, actor, authority, binding, "capture");
    const parts: Buffer[] = [];
    let size = 0;
    for (let more = true; more;) {
      const operation = { kind: "read", path, encoding: "base64", offset: size } as const;
      const found = yield* access.request({ kind: "dispatch", operation, toPublish: true });
      if (found.kind !== "content") return yield* failure("unavailable", "protocol");
      const part = Buffer.from(found.content, found.encoding);
      parts.push(part);
      size += part.length;
      if (size > maxBytes) return yield* failure("invalid_request", "quota");
      more = found.truncated && part.length > 0;
    }
    const bytes = Buffer.concat(parts);
    const values = yield* ports.workspaces.savedValues(threadId);
    const counts = yield* Effect.promise(() =>
      countSavedValues(
        (async function* () {
          yield bytes;
        })(),
        values,
      ),
    );
    if (counts.some((times) => times > 0)) return yield* failure("denied", "saved_value");
    return bytes;
  }, publicResult),
});
