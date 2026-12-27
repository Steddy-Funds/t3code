const { withEntitlementsPlist } = require("expo/config-plugins");

module.exports = function withoutIosPersonalTeamCapabilities(config, options = {}) {
  const keepPushNotifications = options?.keepPushNotifications === true;
  const keepAppGroups = options?.keepAppGroups === true;
  return withEntitlementsPlist(config, (modConfig) => {
    if (!keepPushNotifications) {
      delete modConfig.modResults["aps-environment"];
    }
    delete modConfig.modResults["com.apple.developer.applesignin"];
    if (!keepAppGroups) {
      delete modConfig.modResults["com.apple.security.application-groups"];
    }
    delete modConfig.modResults["com.apple.developer.associated-domains"];
    return modConfig;
  });
};
