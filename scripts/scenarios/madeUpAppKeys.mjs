import * as NodeModule from "node:module";

const GIVES_NONE = `forThread: Effect.fn("AppKeys.forThread")(() => Effect.succeed(null)),`;
const GIVES_MADE_UP = `forThread: Effect.fn("AppKeys.forThread")((threadId) =>
      Effect.sync(() => {
        const url = process.env.MADE_UP_GATEWAY;
        if (!NodeFS.existsSync(process.env.MADE_UP_KEYS_WHILE)) return null;
        const id = NodeCrypto.createHash("md5").update(threadId).digest("hex");
        return { url, publicUrl: url, key: Redacted.make("sk-t3c-" + id) };
      }),
    ),`;

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/appKeys/AppKeys.ts")) return loaded;
    const source = String(loaded.source);
    if (!source.includes("Effect.succeed(null)")) throw new Error("AppKeys.layerNone has changed");
    return {
      ...loaded,
      source: `import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Redacted from "effect/Redacted";
${source
  .replace(/import type \* as Redacted.*\n/u, "")
  .replace(GIVES_NONE, GIVES_MADE_UP)
  .replace("export const layerNone", "const layerMadeUp")}
export const layerNone = Layer.effectDiscard(
  Effect.sync(() => NodeFS.appendFileSync(process.env.MADE_UP_KEYS_BUILDS, "built\\n")),
).pipe(Layer.provideMerge(layerMadeUp));`,
    };
  },
});
