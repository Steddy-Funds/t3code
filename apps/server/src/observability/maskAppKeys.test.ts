import { assert, it } from "@effect/vitest";

import { maskAppKeys, maskAppKeysInChunk, maskedRest, NO_OUTPUT } from "./maskAppKeys.ts";

const KEY = `sk-t3c-${"5f".repeat(16)}`;
const OUTPUT = `a task sk- key=${KEY}\nsk-t3c is a prefix, sk-ant-made-up is not ours ${KEY}`;
const SHOWN =
  "a task sk- key=sk-t3c-[hidden]\nsk-t3c is a prefix, sk-ant-made-up is not ours sk-t3c-[hidden]";

it("hides a key wherever output is cut in two", () => {
  for (let cut = 0; cut <= OUTPUT.length; cut++) {
    const first = maskAppKeysInChunk(NO_OUTPUT, OUTPUT.slice(0, cut));
    const second = maskAppKeysInChunk(first.soFar, OUTPUT.slice(cut));
    const shown = first.text + second.text + maskedRest(second.soFar);
    assert.equal(shown, SHOWN, `cut at ${cut}`);
  }
});

it("hides a key that comes one character at a time", () => {
  let soFar = NO_OUTPUT;
  let shown = "";
  for (const character of OUTPUT) {
    const next = maskAppKeysInChunk(soFar, character);
    shown += next.text;
    soFar = next.soFar;
  }
  assert.equal(shown + maskedRest(soFar), SHOWN);
});

it("hides a key in names and values at any depth, and keeps an event without one as it is", () => {
  assert.deepEqual(maskAppKeys({ list: [{ [`x-${KEY}`]: KEY }], when: 1 }), {
    list: [{ "x-sk-t3c-[hidden]": "sk-t3c-[hidden]" }],
    when: 1,
  });
  const event = { nested: { text: "nothing here", at: new Map() } };
  assert.strictEqual(maskAppKeys(event), event);
});
