import * as NodeURL from "node:url";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, type T3Thread } from "./t3.ts";

const instanceId = ProviderInstanceId.make("scenario-offering-agent");

export const startOfferingAgentThread = Effect.fn("scenario.startOfferingAgentThread")(
  function* (input: {
    readonly baseUrl: string;
    readonly project: string;
    readonly title: string;
    readonly message: string;
    readonly waits?: boolean;
  }) {
    const client = yield* rpcClient(T3_HOME, input.baseUrl);
    yield* client["server.updateSettings"]({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Offering agent",
          enabled: true,
          config: {
            source: "local",
            commandPath: process.execPath,
            commandArgs: [NodeURL.fileURLToPath(new URL("./offering-agent.ts", import.meta.url))],
          },
        },
      },
    });
    const started = yield* makeState(T3_HOME).cli(
      [
        "thread",
        "start",
        input.project,
        input.message,
        "--title",
        input.title,
        "--provider",
        instanceId,
        "--model",
        "default",
        ...(input.waits === false ? [] : ["--wait"]),
        "--json",
      ],
      [0],
    );
    return JSON.parse(started.stdout) as T3Thread;
  },
  Effect.scoped,
);
