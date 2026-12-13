import { describe, expect, it } from "@effect/vitest";

import { cutWindow, EDIT_FORMATS, type EditFormat } from "./EditFormats.ts";
import { assemblePrompt, type ContextBlock } from "./Prompt.ts";

const format: EditFormat = (() => {
  const found = EDIT_FORMATS.taggedLines;
  if (found === undefined) throw new Error("the taggedLines format is not registered");
  return found;
})();

const block = (slot: number, text: string): ContextBlock => ({
  fetcher: `row${slot}`,
  title: `Title ${slot}`,
  slot,
  text,
  tokens: Math.ceil(text.length / 4),
});

const cached = [
  block(0, "rules"),
  block(1, "scope files"),
  block(2, "namespace"),
  block(3, "file: pay.tsp"),
  block(4, "recent outlines"),
  block(5, "user: build the checkout"),
];

const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");

describe("assemblePrompt", () => {
  it("keeps the cached prefix and the system prompt identical whatever the request", () => {
    const first = assemblePrompt(
      format,
      cached,
      [block(6, "- old\n+ new"), block(7, "expected here: str")],
      cutWindow(text, { line: 5, character: 2 }),
    );
    const second = assemblePrompt(
      format,
      cached,
      [block(6, "- another\n+ edit\n- and more"), block(7, "in scope: total: int")],
      cutWindow(text, { line: 20, character: 0 }),
    );

    expect(first.stableLength).toBeGreaterThan(0);
    expect(first.stableLength).toBe(second.stableLength);
    expect(first.user.slice(0, first.stableLength)).toBe(second.user.slice(0, second.stableLength));
    expect(first.system).toBe(second.system);
    expect(first.user).not.toBe(second.user);
    expect(first.user.slice(first.stableLength)).toContain("## Title 6\n- old\n+ new");
    expect(
      first.user.endsWith(
        `## The code\n${format.render(cutWindow(text, { line: 5, character: 2 }))}\n`,
      ),
    ).toBe(true);
  });

  it("leaves empty blocks out and orders by slot, whatever order they come in", () => {
    const prompt = assemblePrompt(
      format,
      [block(5, "chat"), block(2, ""), block(0, "rules"), block(3, "placement")],
      [block(7, "cursor"), block(6, ""), block(6, "history")],
      cutWindow(text, { line: 1, character: 0 }),
    );

    const headings = [...prompt.user.matchAll(/^## (.*)$/gm)].map((match) => match[1]);
    expect(headings).toEqual(["Title 0", "Title 3", "Title 5", "Title 6", "Title 7", "The code"]);
    expect(prompt.user).not.toContain("Title 2");
    expect(prompt.user.slice(0, prompt.stableLength)).toBe(
      "## Title 0\nrules\n\n## Title 3\nplacement\n\n## Title 5\nchat\n\n",
    );
  });

  it("has a zero stable length when nothing is cached", () => {
    const prompt = assemblePrompt(format, [], [], cutWindow(text, { line: 0, character: 0 }));

    expect(prompt.stableLength).toBe(0);
    expect(prompt.user.startsWith("## The code\n")).toBe(true);
  });
});
