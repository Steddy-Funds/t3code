/**
 * A project's saved values live in the secret store, never in settings.json or on the wire, as
 * `{value: "", valueRedacted: true}`; sending that back keeps the secret.
 */
import type { SavedValue, SavedValues, ServerSettings } from "@t3tools/contracts";

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

const secretNameOf = (projectId: string, name: string) =>
  `saved-value-${encode(projectId)}-${encode(name)}`;

function* savedValuesOf(settings: ServerSettings) {
  for (const [projectId, { savedValues }] of Object.entries(settings.projectSettingsOverrides))
    for (const [name, saved] of Object.entries(savedValues ?? {}))
      yield { secretName: secretNameOf(projectId, name), saved };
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

export type SavedValueChange =
  | { readonly kind: "write"; readonly secretName: string; readonly value: string }
  | { readonly kind: "remove"; readonly secretName: string };

/** The secret-store changes from `current` to `next`, and the redacted settings to persist. */
export function planSavedValues(
  current: ServerSettings,
  next: ServerSettings,
): { readonly settings: ServerSettings; readonly changes: ReadonlyArray<SavedValueChange> } {
  const stored = new Map<string, SavedValue>();
  for (const { secretName, saved } of savedValuesOf(current))
    if (saved.value || saved.valueRedacted) stored.set(secretName, saved);
  const changes: SavedValueChange[] = [];
  const settings = mapSavedValues(next, ({ enabled, value, valueRedacted }, secretName) => {
    const before = stored.get(secretName);
    // One typed into the file is still there, and moves to the store now.
    const written = value || (valueRedacted && before?.value);
    if (written) changes.push({ kind: "write", secretName, value: written });
    else if (!valueRedacted || !before) return { enabled, value: "" };
    stored.delete(secretName);
    return { enabled, value: "", valueRedacted: true };
  });
  for (const secretName of stored.keys()) changes.push({ kind: "remove", secretName });
  return { settings, changes };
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
