/** How one family of models is asked: a new model is a row. The first row whose `match` fits wins. */
export interface ModelProfile {
  readonly match: RegExp;
  /** Body fields beyond the common ones. */
  readonly params: Readonly<Record<string, unknown>>;
  /** An `EDIT_FORMATS` id. */
  readonly format: string;
  readonly maxOutputTokens: number;
}

export const MODEL_PROFILES: ReadonlyArray<ModelProfile> = [
  // Luna reasons by default; a tab completion has no time for it.
  { match: /-luna$/, params: { reasoning_effort: "none" }, format: "taggedLines", maxOutputTokens: 120 },
  { match: /^claude-haiku-/, params: {}, format: "taggedLines", maxOutputTokens: 160 },
  // The tab models' own prompt format is not public; they read tagged lines well enough.
  { match: /^tab_/, params: {}, format: "taggedLines", maxOutputTokens: 120 },
  { match: /./, params: {}, format: "taggedLines", maxOutputTokens: 160 },
];

export const profileFor = (model: string): ModelProfile =>
  MODEL_PROFILES.find((profile) => profile.match.test(model)) ??
  (MODEL_PROFILES.at(-1) as ModelProfile);

const LUNA = /^gpt-(\d+(?:\.\d+)*)-luna$/;

/** The newest `gpt-<version>-luna` a model API lists, versions compared number by number. */
export function newestLuna(models: ReadonlyArray<string>): string | undefined {
  let best: { readonly id: string; readonly version: ReadonlyArray<number> } | undefined;
  for (const id of models) {
    const match = LUNA.exec(id);
    if (match === null) continue;
    const version = (match[1] as string).split(".").map(Number);
    if (best === undefined || compareVersions(version, best.version) > 0) best = { id, version };
  }
  return best?.id;
}

function compareVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
