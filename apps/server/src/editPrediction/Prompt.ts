import type { EditFormat, Window } from "./EditFormats.ts";

export interface ContextBlock {
  readonly fetcher: string;
  readonly title: string;
  readonly slot: number;
  readonly text: string;
  readonly tokens: number;
}

export interface Prompt {
  readonly system: string;
  readonly user: string;
  /** Characters of `user` before the first block that changes with each request. */
  readonly stableLength: number;
}

const section = (block: ContextBlock) => `## ${block.title}\n${block.text}\n\n`;

const bySlot = (blocks: ReadonlyArray<ContextBlock>) =>
  blocks.filter((block) => block.text !== "").toSorted((left, right) => left.slot - right.slot);

/**
 * What changes least comes first: the format's rules, then the blocks cached since the file
 * opened, then this request's own. A provider that caches prompt prefixes reuses all but the tail.
 */
export function assemblePrompt(
  format: EditFormat,
  cached: ReadonlyArray<ContextBlock>,
  fresh: ReadonlyArray<ContextBlock>,
  window: Window,
): Prompt {
  const stable = bySlot(cached).map(section).join("");
  const perRequest = bySlot(fresh).map(section).join("");
  return {
    system: format.instructions,
    user: `${stable}${perRequest}## The code\n${format.render(window)}\n`,
    stableLength: stable.length,
  };
}
