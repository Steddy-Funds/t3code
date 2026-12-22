import {
  isSavedValueLength,
  type ProjectId,
  SAVED_VALUE_MAX_CHARS,
  SAVED_VALUE_MIN_CHARS,
  savedValueNameProblem,
  type ServerSettings,
} from "@t3tools/contracts";
import { type M, msg } from "gt-i18n";

type Overrides = Pick<ServerSettings, "projectSettingsOverrides">;

export const SAVED_VALUES_DESCRIPTION = msg(
  "Logins and keys for commands in this project’s sandboxes. An agent names the one a command needs, and the command gets it as an environment variable.",
);

export const projectSavedValues = (settings: Overrides, projectId: ProjectId) =>
  Object.entries(settings.projectSettingsOverrides[projectId]?.savedValues ?? {})
    .map(([name, { enabled }]) => ({ name, enabled }))
    .sort((a, b) => a.name.localeCompare(b.name));

/** What to save of a typed text. Programs refuse a key of several lines without its last line break. */
export function savedValueOf(typed: string) {
  const text = typed.trim();
  return text.includes("\n") ? `${text}\n` : text;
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
