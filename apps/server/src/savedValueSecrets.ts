// oxlint-disable effecttsgo/node-builtin-import -- secret names are made in synchronous helpers
/**
 * A project's saved values live in the secret store, never in settings.json or on the wire, as
 * `{value: "", valueRedacted: true}`; sending that back keeps the secret.
 */
import type { SavedValue, SavedValues, ServerSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";

// A file name has fewer characters than an id and a name can have together, and may ignore case.
const hash = (...of: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(of)).digest("hex");

const secretNameOf = (projectId: string, name: string) => `saved-value-${hash(projectId, name)}`;

/**
 * Values a person replaced or removed. No command gets one again, but a sandbox or save from before
 * can still hold it, so T3 goes on hiding it and looking for it.
 */
export const RetiredSavedValues = Schema.Array(
  Schema.Struct({ name: Schema.String, value: Schema.String, retiredAtMs: Schema.Number }),
);
export type RetiredSavedValues = typeof RetiredSavedValues.Type;

export const retiredSecretNameOf = (projectId: string) =>
  `saved-values-retired-${hash(projectId)}`;

function* savedValuesOf(settings: ServerSettings) {
  for (const [projectId, { savedValues }] of Object.entries(settings.projectSettingsOverrides))
    for (const [name, saved] of Object.entries(savedValues ?? {}))
      yield { projectId, name, secretName: secretNameOf(projectId, name), saved };
}

function mapSavedValues(
  settings: ServerSettings,
  map: (saved: SavedValue, secretName: string) => SavedValue,
): ServerSettings {
  const mapped = (projectId: string, savedValues: SavedValues) =>
    Object.fromEntries(
      Object.entries(savedValues).map(([name, saved]) => [
        name,
        map(saved, secretNameOf(projectId, name)),
      ]),
    );
  return {
    ...settings,
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(settings.projectSettingsOverrides).map(([id, overrides]) => [
        id,
        overrides.savedValues
          ? { ...overrides, savedValues: mapped(id, overrides.savedValues) }
          : overrides,
      ]),
    ),
  };
}

/** What a client sees. */
export const redactSavedValues = (settings: ServerSettings) =>
  mapSavedValues(settings, ({ enabled, value, valueRedacted }) => ({
    enabled,
    value: "",
    ...((value || valueRedacted) && { valueRedacted: true }),
  }));

export type SavedValueChange = { readonly secretName: string } & (
  | { readonly kind: "write"; readonly value: string }
  | { readonly kind: "remove" }
);

/** A stored value that a change takes away. */
export interface ReplacedSavedValue {
  readonly projectId: string;
  readonly name: string;
  readonly secretName: string;
  /** What was typed into the file and never moved to the store. */
  readonly inline: string;
  readonly by: string | null;
}

/** The secret-store changes from `current` to `next`, and the redacted settings to persist. */
export function planSavedValues(
  current: ServerSettings,
  next: ServerSettings,
): {
  readonly settings: ServerSettings;
  readonly changes: ReadonlyArray<SavedValueChange>;
  readonly replaced: ReadonlyArray<ReplacedSavedValue>;
} {
  const stored = new Map<string, SavedValue>();
  const owners = new Map<string, Pick<ReplacedSavedValue, "projectId" | "name">>();
  for (const { projectId, name, secretName, saved } of savedValuesOf(current)) {
    if (!saved.value && !saved.valueRedacted) continue;
    stored.set(secretName, saved);
    owners.set(secretName, { projectId, name });
  }
  const changes: SavedValueChange[] = [];
  const replaced: ReplacedSavedValue[] = [];
  const replace = (secretName: string, inline: string, by: string | null) => {
    const owner = owners.get(secretName);
    if (owner) replaced.push({ ...owner, secretName, inline, by });
  };
  const settings = mapSavedValues(next, ({ enabled, value, valueRedacted }, secretName) => {
    const before = stored.get(secretName);
    // One typed into the file is still there, and moves to the store now.
    const written = value || (valueRedacted && before?.value);
    if (written) {
      changes.push({ kind: "write", secretName, value: written });
      if (before) replace(secretName, before.value, written);
    } else if (!valueRedacted || !before) return { enabled, value: "" };
    stored.delete(secretName);
    return { enabled, value: "", valueRedacted: true };
  });
  for (const [secretName, { value }] of stored) {
    changes.push({ kind: "remove", secretName });
    replace(secretName, value, null);
  }
  return { settings, changes, replaced };
}

/** The secret names whose values `materializeSavedValues` needs. */
export const savedValueSecretNames = (settings: ServerSettings): ReadonlyArray<string> =>
  [...savedValuesOf(settings)].flatMap(({ secretName, saved }) =>
    saved.valueRedacted && !saved.value ? [secretName] : [],
  );

/** Settings with the stored values filled back in, for commands in a sandbox. */
export const materializeSavedValues = (
  settings: ServerSettings,
  secrets: ReadonlyMap<string, string>,
) =>
  mapSavedValues(settings, (saved, secretName) =>
    saved.valueRedacted && !saved.value
      ? { ...saved, value: secrets.get(secretName) ?? "" }
      : saved,
  );
