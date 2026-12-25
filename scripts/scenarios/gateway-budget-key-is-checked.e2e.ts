// oxlint-disable-next-line effecttsgo/node-builtin-import -- a fake gateway for the server to call
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const ACCEPTED_KEY = "scenario-manager-key";

const gatewayWithBudgetsOff = () =>
  NodeHttp.createServer((request, response) => {
    const accepted = request.headers.authorization === `Bearer ${ACCEPTED_KEY}`;
    response.writeHead(accepted ? 200 : 401, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        accepted ? { version: 1, enabled: false } : { error: { message: "invalid key" } },
      ),
    );
  });

test(
  "Gateway budget settings check the saved key against the gateway",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const gateway = gatewayWithBudgetsOff();
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const { port } = gateway.address() as NodeNet.AddressInfo;
    const saveKey = async (key: string) => {
      await screen.getByLabel("Gateway key").fill(key);
      await browser.keyboard.press("Enter");
      await screen.getByRole("button", "Check connection").tap();
    };
    try {
      await t3.project("demo");
      await t3.open("/settings/providers");
      await screen.getByLabel("Gateway URL").fill(`http://127.0.0.1:${port}`);
      await browser.keyboard.press("Enter");

      await saveKey("scenario-wrong-key");
      await expect(screen.getByText("The gateway rejected the key.")).toBeVisible();
      await app.screenshot("key-rejected");

      await saveKey(ACCEPTED_KEY);
      await expect(
        screen.getByText("The gateway accepted the key, but its budgets are turned off."),
      ).toBeVisible();
      await app.screenshot("key-accepted");
    } finally {
      await new Promise((resolve) => gateway.close(resolve));
    }
  },
);
