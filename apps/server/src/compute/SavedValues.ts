import type { ComputeCommandOutput, ComputeDispatchResult } from "@t3tools/contracts";

export interface ComputeSavedValue {
  readonly name: string;
  readonly value: string;
  readonly enabled: boolean;
}
type Values = ReadonlyArray<Pick<ComputeSavedValue, "name" | "value">>;

const HIDDEN = "***";

/** Reads all of `content`, and names a saved value in it, if any. */
export async function findSavedValue(content: AsyncIterable<Buffer>, values: Values) {
  const wanted = values.map(({ name, value }) => ({ name, bytes: Buffer.from(value, "utf8") }));
  const longest = Math.max(1, ...wanted.map(({ bytes }) => bytes.length));
  let found: string | null = null;
  let tail = Buffer.alloc(0);
  for await (const chunk of content) {
    if (found !== null || !wanted.length) continue;
    const seen = Buffer.concat([tail, chunk]);
    found = wanted.find(({ bytes }) => seen.includes(bytes))?.name ?? null;
    tail = seen.subarray(Math.max(0, seen.length - longest + 1));
  }
  return found;
}

/**
 * Hides saved values in what an agent reads, so that they don't end up in the thread by accident. An
 * agent that means to can still print one in another form.
 */
export function hideSavedValues(values: Values) {
  // One value can be part of another.
  const secrets = values.map(({ value }) => value).toSorted((a, b) => b.length - a.length);
  const hide = (text: string) => {
    let shown = text;
    for (const secret of secrets) shown = shown.replaceAll(secret, HIDDEN);
    return shown;
  };
  /** Output that lost its beginning can start in the middle of a value. */
  const hideEnd = (text: string) => {
    for (const secret of secrets)
      for (let from = 1; from <= secret.length - 4; from++)
        if (text.startsWith(secret.slice(from)))
          return `${HIDDEN}${text.slice(secret.length - from)}`;
    return text;
  };
  const output = ({ stdout, stderr, truncated }: ComputeCommandOutput) => {
    const shown = (text: string) => hide(truncated ? hideEnd(text) : text);
    return { stdout: shown(stdout), stderr: shown(stderr), truncated };
  };
  const base64 = (content: string) => {
    const bytes = Buffer.from(content, "base64").toString("latin1");
    let shown = bytes;
    for (const secret of secrets)
      shown = shown.replaceAll(Buffer.from(secret, "utf8").toString("latin1"), HIDDEN);
    return shown === bytes ? content : Buffer.from(shown, "latin1").toString("base64");
  };
  return (result: ComputeDispatchResult): ComputeDispatchResult => {
    if (!secrets.length) return result;
    switch (result.kind) {
      case "job":
        return result.output ? { ...result, output: output(result.output) } : result;
      case "content": {
        const { content, encoding } = result;
        return { ...result, content: encoding === "utf8" ? hide(content) : base64(content) };
      }
      case "matches":
        return {
          ...result,
          matches: result.matches.map((match) => ({ ...match, text: hide(match.text) })),
        };
      default:
        return result;
    }
  };
}
