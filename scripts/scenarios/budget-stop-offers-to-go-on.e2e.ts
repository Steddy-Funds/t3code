import { ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A thread stopped by its budget offers to go on, and one click does it",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("Import cleanup");
    const thread = await t3.thread({ project, title: "Clean up the imports", messages: ["Start"] });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["threadBudget.set"]({
          threadId: ThreadId.make(thread.threadId),
          dueAt: DateTime.add(yield* DateTime.now, { seconds: 2 }),
        });
      }).pipe(Effect.scoped),
    );
    await t3.open(thread);

    const goOn = screen
      .getByRole("group", { name: "Quick actions" })
      .getByRole("button", { name: /^Let it go on, to / });
    await goOn.waitFor({ timeout: 60_000 });
    await app.screenshot("stopped-with-the-offer");
    const offered = (await goOn.textContent()) ?? "";
    await goOn.click();

    await expect(goOn).toHaveCount(0);
    await expect(screen.getByText(offered, { exact: true })).toBeVisible();
    await app.screenshot("goes-on");
  },
);
