/**
 * What turning tab completion on chooses: the user's pick (2026-12-13), cheap and as fast as
 * Luna at no reasoning. A fixed id: a newer model is a choice someone makes, never automatic.
 */
export const DEFAULT_TAB_COMPLETION_MODEL = "gpt-6.3-astra";
export const SCOPE_RESOLVER_MODEL = "gpt-6.3-astra";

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
  // Both reason by default; a tab completion has no time for it. The proxy ignores a
  // `service_tier` today (every tier answers "default"): add one here the day it honours it.
  {
    match: /-astra$/,
    params: { reasoning_effort: "none" },
    format: "taggedLines",
    maxOutputTokens: 120,
  },
  {
    match: /-luna$/,
    params: { reasoning_effort: "none" },
    format: "taggedLines",
    maxOutputTokens: 120,
  },
  // Through the proxy Haiku reasons too, and spends the whole output cap on it without this.
  {
    match: /^claude-haiku-/,
    params: { reasoning_effort: "none" },
    format: "taggedLines",
    maxOutputTokens: 160,
  },
  // The tab models' own prompt format is not public; they read tagged lines well enough.
  { match: /^tab_/, params: {}, format: "taggedLines", maxOutputTokens: 120 },
  { match: /./, params: {}, format: "taggedLines", maxOutputTokens: 160 },
];

export const profileFor = (model: string): ModelProfile =>
  MODEL_PROFILES.find((profile) => profile.match.test(model)) ??
  (MODEL_PROFILES.at(-1) as ModelProfile);
