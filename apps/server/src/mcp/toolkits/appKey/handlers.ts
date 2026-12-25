import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as AppKeys from "../../../appKeys/AppKeys.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { AppKeyToolkit } from "./tools.ts";

const LONGEST_LABEL = 60;

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const refusedAs = {
  no_child_keys: "capability_denied",
  unreachable: "orchestration_error",
  label_taken: "invalid_request",
  thread_ended: "invalid_request",
} as const satisfies Record<AppKeys.AppKeyRefusedError["reason"], OrchestratorMcpFailure["code"]>;

export const layer = McpToolAccess.toLayer(
  AppKeyToolkit,
  Effect.gen(function* () {
    const appKeys = yield* AppKeys.AppKeys;
    const secrets = yield* SecretRequests.SecretRequests;
    return {
      t3_app_key: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_app_key");
          const label = input.label.replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
          if (label === "" || [...label].length > LONGEST_LABEL)
            return yield* failure(
              "invalid_request",
              `label must have 1 to ${LONGEST_LABEL} characters.`,
            );
          if (input.usd !== undefined && !(input.usd > 0))
            return yield* failure("invalid_request", "usd must be above 0.");
          const made = yield* appKeys
            .make({ threadId: thread.threadId, label, usd: input.usd })
            .pipe(Effect.mapError((error) => failure(refusedAs[error.reason], error.message)));
          const file = yield* secrets
            .savePasted({
              threadId: thread.threadId,
              requestNamespace: "app-key",
              requestKey: made.id,
              value: Redacted.value(made.key),
            })
            .pipe(
              Effect.mapError(() =>
                failure(
                  "orchestration_error",
                  "The key was made but its file could not be written. Ask again with another label.",
                ),
              ),
            );
          return { file, url: made.url };
        }),
      ),
    };
  }),
);
