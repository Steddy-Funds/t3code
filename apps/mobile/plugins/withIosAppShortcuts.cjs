"use strict";

// Compiles the App Shortcuts (Action Button, Siri, Spotlight) into the app target. iOS reads App
// Shortcuts only from the app's own App Intents metadata, so they cannot live in a local module's pod.

const path = require("path");
const fs = require("fs");
const { IOSConfig, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const SOURCE = path.join("modules", "t3-app-intents", "app-target", "T3AppShortcuts.swift");
const FILE_NAME = "T3AppShortcuts.swift";

function withShortcutsFile(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const projectName = cfg.modRequest.projectName;
      if (!projectName) throw new Error("withIosAppShortcuts: the iOS project name is unknown.");
      const destination = path.join(cfg.modRequest.platformProjectRoot, projectName, FILE_NAME);
      fs.copyFileSync(path.join(cfg.modRequest.projectRoot, SOURCE), destination);
      return cfg;
    },
  ]);
}

function withShortcutsSource(config) {
  return withXcodeProject(config, (cfg) => {
    const projectName = cfg.modRequest.projectName;
    if (!projectName) throw new Error("withIosAppShortcuts: the iOS project name is unknown.");
    const filepath = `${projectName}/${FILE_NAME}`;
    if (!cfg.modResults.hasFile(filepath)) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath,
        groupName: projectName,
        project: cfg.modResults,
      });
    }
    return cfg;
  });
}

module.exports = function withIosAppShortcuts(config) {
  return withShortcutsSource(withShortcutsFile(config));
};
