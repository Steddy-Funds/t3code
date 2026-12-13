import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import { fixture, report } from "./common.mjs";
import { EDIT_FORMATS, cutWindow } from "../../apps/server/src/editPrediction/EditFormats.ts";
import { TSP_RULES_PLACEHOLDER } from "../../apps/server/src/editPrediction/ContextFetchers.ts";
import { assemblePrompt } from "../../apps/server/src/editPrediction/Prompt.ts";

const key = NodeUtil.parseEnv(
  NodeFS.readFileSync(process.env.HOME + "/projects/steddyfunds.ai/.env", "utf8"),
).CLIPROXYAPI_API_KEY;
if (!key) throw Error("Missing proxy key");
const base = "http://127.0.0.1:8317/v1/";
const headers = { authorization: "Bearer " + key, "Content-Type": "application/json" };
const models = ["gpt-6.3-astra", "tab_jump_flash_lite_preview"];
const served = (await (await fetch(base + "models", { headers })).json()).data;
for (const model of models)
  if (!served.some((m) => m.id === model)) throw Error("Unavailable " + model);
const format = EDIT_FORMATS.taggedLines;
const lines = fixture.split("\n");
const states = lines.flatMap((line, i) =>
  line.trim().length > 14 && !line.includes("/*") ? [i] : [],
);
async function trial(model, line) {
  const caret = { line, character: Math.ceil(lines[line].length * 0.6) };
  const text = lines.with(line, lines[line].slice(0, caret.character)).join("\n");
  const window = cutWindow(text, caret);
  const prompt = assemblePrompt(
    format,
    [{ title: "Language rules", slot: 0, text: TSP_RULES_PLACEHOLDER }],
    [],
    window,
  );
  const parser = format.parser(window);
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const res = await fetch(base + "chat/completions", {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      model,
      stream: true,
      max_tokens: 120,
      ...(model.startsWith("gpt") ? { reasoning_effort: "none" } : {}),
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
    }),
  });
  if (!res.ok) {
    await res.body.cancel();
    return { status: res.status };
  }
  let first,
    edit,
    reply,
    pending = "";
  stream: for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop();
    for (const part of parts) {
      if (!part.startsWith("data:") || part.includes("[DONE]")) continue;
      const delta = JSON.parse(part.slice(5)).choices?.[0]?.delta?.content;
      if (!delta) continue;
      first ??= elapsed();
      reply = parser.feed(delta);
      if (reply.changes.length) edit ??= elapsed();
      if (reply.done) break stream;
    }
  }
  reply = parser.end();
  const valid = format.toPrediction(text, window, reply).edits.length > 0;
  return { first, edit: valid ? (edit ?? elapsed()) : undefined, total: elapsed(), valid };
}
const results = [];
for (const line of states.slice(0, Number(process.argv[2] ?? 1))) {
  const pair = await Promise.all(
    models.map((model) => trial(model, line).catch((error) => ({ status: error.name }))),
  );
  console.log(line, JSON.stringify(pair));
  results.push(pair);
  if (pair.some((x) => x.status === 429)) break;
}
for (const [i, model] of models.entries()) {
  for (const name of ["first", "edit", "total"])
    report(model + " " + name, results.map((pair) => pair[i][name]).filter(Number.isFinite));
}
report(
  "first usable full answer",
  results.flatMap((pair) =>
    pair.some((x) => x.valid) ? [Math.min(...pair.filter((x) => x.valid).map((x) => x.total))] : [],
  ),
);
