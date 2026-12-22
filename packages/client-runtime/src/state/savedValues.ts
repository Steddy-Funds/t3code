import {
  isSavedValueLength,
  type ProjectId,
  SAVED_VALUE_MAX_CHARS,
  SAVED_VALUE_MIN_CHARS,
  savedValueNameProblem,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { type M, msg } from "gt-i18n";

type Overrides = Pick<ServerSettings, "projectSettingsOverrides">;

export const SAVED_VALUES_DESCRIPTION = msg(
  "Logins and keys for commands in this project’s sandboxes. An agent names the one a command needs, and the command gets it as an environment variable.",
);

export const projectSavedValues = (settings: Overrides, projectId: ProjectId) =>
  Object.entries(settings.projectSettingsOverrides[projectId]?.savedValues ?? {})
    .map(([name, { enabled }]) => ({ name, enabled }))
    .toSorted((a, b) => a.name.localeCompare(b.name));

/** `null` removes it. */
export function savedValuePatch(
  settings: Overrides,
  projectId: ProjectId,
  name: string,
  change: { readonly value: string } | { readonly enabled: boolean } | null,
): ServerSettingsPatch {
  const entry = settings.projectSettingsOverrides[projectId] ?? {};
  const { [name]: stored, ...others } = entry.savedValues ?? {};
  const changed =
    change && "value" in change
      ? { enabled: stored?.enabled ?? true, value: change.value }
      : change && stored && { ...stored, enabled: change.enabled };
  return {
    projectSettingsOverrides: {
      [projectId]: { ...entry, savedValues: { ...others, ...(changed && { [name]: changed }) } },
    },
  };
}

export function savedValueNameError(name: string, resolve: M): string | null {
  switch (savedValueNameProblem(name)) {
    case "name":
      return resolve(msg("Use letters, digits and underscores, and don’t start with a digit."));
    case "reserved":
      return resolve(msg("A command already uses this name. Choose another."));
    default:
      return null;
  }
}

export const savedValueError = (value: string, resolve: M) =>
  isSavedValueLength(value)
    ? null
    : resolve(
        msg`Enter ${{ min: SAVED_VALUE_MIN_CHARS }} to ${{ max: SAVED_VALUE_MAX_CHARS }} characters.`,
      );
