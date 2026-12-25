// oxlint-disable effecttsgo/node-builtin-import -- The server spawns this file's agent by path.
import * as NodeURL from "node:url";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const OFFER = JSON.stringify([
  { label: "Merge it now", says: "Merge the release now." },
  { label: "Wait until Monday" },
]);

test(
  "A click on a quick action sends it with the text typed so far, and the offer goes",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("Release desk");
    const instanceId = ProviderInstanceId.make("scenario-offering-agent");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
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
                commandArgs: [
                  NodeURL.fileURLToPath(new URL("./offering-agent.ts", import.meta.url)),
                ],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    const started = await runPromise(
      makeState(T3_HOME).cli(
        [
          "thread",
          "start",
          project,
          `Get the release ready, then check with me. [offer ${OFFER}]`,
          "--title",
          "Autumn release",
          "--provider",
          instanceId,
          "--model",
          "default",
          "--wait",
          "--json",
        ],
        [0],
      ),
    );
    await t3.open(JSON.parse(started.stdout) as { threadId: string });

    const actions = screen.getByRole("group", { name: "Quick actions" });
    await actions.waitFor();
    await screen.getByRole("textbox").first().fill("Tell the team first.");
    await app.screenshot("offered-with-typed-text");
    await actions.getByRole("button", { name: "Merge it now" }).click();

    await expect(screen.getByText("Merged. The release goes out tonight.")).toBeVisible();
    await expect(screen.getByText("Merge the release now.")).toBeVisible();
    await expect(screen.getByText("Tell the team first.")).toBeVisible();
    await expect(actions).toHaveCount(0);
    await app.screenshot("sent-as-the-users-message");
  },
);
