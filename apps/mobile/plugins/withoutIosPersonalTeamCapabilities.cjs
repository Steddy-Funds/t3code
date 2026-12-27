const { withEntitlementsPlist } = require("expo/config-plugins");

module.exports = function withoutIosPersonalTeamCapabilities(config, options = {}) {
  const keepAppGroups = options?.keepAppGroups === true;
  return withEntitlementsPlist(config, (modConfig) => {
    delete modConfig.modResults["aps-environment"];
    delete modConfig.modResults["com.apple.developer.applesignin"];
    if (!keepAppGroups) {
      delete modConfig.modResults["com.apple.security.application-groups"];
    }
    delete modConfig.modResults["com.apple.developer.associated-domains"];
    return modConfig;
  });
};
