import * as NodeModule from "node:module";

const LAYER = "export const layer = Layer.effect(AppKeys, make);";

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/appKeys/AppKeys.ts")) return loaded;
    const source = String(loaded.source);
    if (!source.includes(LAYER)) throw new Error("AppKeys.layer has changed");
    return {
      ...loaded,
      source: `import * as NodeFS from "node:fs";
${source.replace(
  LAYER,
  `export const layer = Layer.effect(
  AppKeys,
  Effect.andThen(
    Effect.sync(() => NodeFS.appendFileSync(process.env.APP_KEYS_BUILDS, "built\\n")),
    make,
  ),
);`,
)}`,
    };
  },
});
