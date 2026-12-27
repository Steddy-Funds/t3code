import { assert, describe, it } from "vite-plus/test";

import { verifyPreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
  electron.contextBridge.exposeInMainWorld("__clerk_internal_electron_passkeys", {});
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    allowFirePanel: () => undefined,
    showFirePanel: () => undefined,
    resizeFirePanel: () => undefined,
    hideFirePanel: () => undefined,
    getFireFrontmostState: () => undefined,
    onFireKey: () => undefined,
    onCapture: () => undefined,
    requestFireCapture: () => undefined,
    listPendingCaptures: () => undefined,
    readCapture: () => undefined,
    acknowledgeCapture: () => undefined,
    discardCapture: () => undefined,
    onSnapShotShortcutChanged: () => undefined,
    pickFolder: (options) => electron.ipcRenderer.invoke(PICK_FOLDER_CHANNEL, options),
  });
`;

describe("desktop preload bundle verifier", () => {
  it("requires all five fire panel methods in the sandbox", () => {
    verifyPreloadBundle(validPreload);
    const withoutPanel = validPreload.replace(
      /^    (?:\w+FirePanel|getFireFrontmostState):.*$/gm,
      "",
    );
    assert.throws(
      () => verifyPreloadBundle(withoutPanel),
      /missing executable APIs: allowFirePanel, showFirePanel, resizeFirePanel, hideFirePanel, getFireFrontmostState/,
    );
  });

  it("requires the Fire and forget capture bridge", () => {
    verifyPreloadBundle(validPreload);
    assert.throws(
      () => verifyPreloadBundle(validPreload.replace("onFireKey: () => undefined,", "")),
      /missing executable APIs: onFireKey/,
    );
  });

  it("rejects a required API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          validPreload.replace(
            "getClientPlatform: () => process.platform,",
            "getClientPlatform: undefined,",
          ),
        ),
      /missing executable APIs: getClientPlatform/,
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });
});
