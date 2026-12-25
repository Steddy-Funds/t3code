const MARK = "t3c-";
const KEY = /t3c-[0-9a-f]{8,}/g;
const MASK = `${MARK}[hidden]`;
const DIGITS_AT_THE_END = /(?<=t3c-)[0-9a-f]*$/;
const MOST_DIGITS_HELD_BACK = 64;

const REST_OF_A_CUT_KEY = /^(?:3?c?-)?[0-9a-f]{16,32}(?![0-9a-f])/;

export function maskAppKeysIn(text: string, startsInAKey = false): string {
  const whole = startsInAKey ? text.replace(REST_OF_A_CUT_KEY, MASK) : text;
  return whole.includes(MARK) ? whole.replace(KEY, MASK) : whole;
}

export function maskAppKeys<Value>(value: Value): Value {
  if (typeof value === "string") return maskAppKeysIn(value) as Value;
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    let masked: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index++) {
      const part = maskAppKeys<unknown>(value[index]);
      if (part !== value[index]) (masked ??= [...value])[index] = part;
    }
    return (masked ?? value) as Value;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  let masked: Record<string, unknown> | undefined;
  for (const [name, held] of Object.entries(value)) {
    const part = maskAppKeys<unknown>(held);
    const key = maskAppKeysIn(name);
    if (part === held && key === name) continue;
    masked ??= { ...(value as Record<string, unknown>) };
    if (key !== name) delete masked[name];
    masked[key] = part;
  }
  return (masked ?? value) as Value;
}

export interface OutputSoFar {
  readonly shownAtTheEnd: string;
  readonly heldBack: string;
}

export const NO_OUTPUT: OutputSoFar = { shownAtTheEnd: "", heldBack: "" };

export function maskAppKeysInChunk(
  { shownAtTheEnd, heldBack }: OutputSoFar,
  chunk: string,
): { readonly text: string; readonly soFar: OutputSoFar } {
  const output = shownAtTheEnd + heldBack + chunk;
  const digits = DIGITS_AT_THE_END.exec(output)?.[0] ?? "";
  const held = digits.length > MOST_DIGITS_HELD_BACK ? "" : digits;
  const shown = maskAppKeysIn(output.slice(0, output.length - held.length));
  return {
    text: shown.slice(shownAtTheEnd.length),
    soFar: { shownAtTheEnd: shown.slice(-MARK.length), heldBack: held },
  };
}

export const maskedRest = ({ shownAtTheEnd, heldBack }: OutputSoFar) =>
  maskAppKeysIn(shownAtTheEnd + heldBack).slice(shownAtTheEnd.length);
