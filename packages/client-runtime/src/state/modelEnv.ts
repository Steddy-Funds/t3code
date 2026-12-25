import {
  MODEL_ENV_KEY,
  MODEL_ENV_URL,
  type ModelEnv,
  modelEnvProblem,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
  type T3ProjectFile,
} from "@t3tools/contracts";
import { type M, msg } from "gt-i18n";

type Overrides = Pick<ServerSettings, "projectSettingsOverrides">;

export const MODEL_ENV_DESCRIPTION = msg(
  "For an app that calls models itself, such as an eval or a script. An agent’s shell gets these variables, with a gateway key of the thread’s own, so the app’s calls count on that thread.",
);

export interface ProjectModelEnv {
  readonly source: "project" | "t3.json" | null;
  readonly variables: ModelEnv;
  readonly fileHasVariables: boolean;
}

export function projectModelEnv(
  settings: Overrides,
  projectId: ProjectId,
  file: T3ProjectFile | null,
): ProjectModelEnv {
  const own = settings.projectSettingsOverrides[projectId]?.modelEnv;
  const inFile = file?.modelEnv ?? {};
  const fileHasVariables = Object.keys(inFile).length > 0;
  if (own !== undefined) return { source: "project", variables: own, fileHasVariables };
  return { source: fileHasVariables ? "t3.json" : null, variables: inFile, fileHasVariables };
}

export const modelEnvRows = (variables: ModelEnv) =>
  Object.entries(variables)
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => a.name.localeCompare(b.name));

export const withModelEnvVariable = (current: ProjectModelEnv, name: string, value: string) => ({
  ...current.variables,
  [name]: value,
});

export function withoutModelEnvVariable(current: ProjectModelEnv, name: string): ModelEnv | null {
  const { [name]: _removed, ...rest } = current.variables;
  return Object.keys(rest).length === 0 && !current.fileHasVariables ? null : rest;
}

export function modelEnvPatch(
  settings: Overrides,
  projectId: ProjectId,
  modelEnv: ModelEnv | null,
): Pick<ServerSettingsPatch, "projectSettingsOverrides"> {
  const { modelEnv: _replaced, ...others } = settings.projectSettingsOverrides[projectId] ?? {};
  return {
    projectSettingsOverrides: {
      [projectId]: modelEnv === null ? others : { ...others, modelEnv },
    },
  };
}

export function modelEnvError(name: string, value: string, resolve: M): string | null {
  switch (modelEnvProblem(name, value)) {
    case "name":
      return resolve(msg("Use letters, digits and underscores, and don’t start with a digit."));
    case "shell":
      return resolve(msg("Shells and other programs use this name themselves. Choose another."));
    case "t3":
      return resolve(msg("T3 Code or an agent uses this name itself. Choose another."));
    case "value":
      return resolve(
        msg("Enter a path that starts with / and has only letters, digits and . _ ~ / -"),
      );
    default:
      return null;
  }
}

export type ModelEnvValueKind = "key" | "url" | "empty";

export const MODEL_ENV_VALUE_KINDS: ReadonlyArray<{
  readonly kind: ModelEnvValueKind;
  readonly label: string;
}> = [
  { kind: "key", label: msg("The thread’s own key") },
  { kind: "url", label: msg("The gateway’s address") },
  { kind: "empty", label: msg("An empty value") },
];

export const modelEnvValueKind = (value: string): ModelEnvValueKind =>
  value === MODEL_ENV_KEY ? "key" : value === "" ? "empty" : "url";

export const modelEnvPath = (value: string) =>
  value.startsWith(MODEL_ENV_URL) ? value.slice(MODEL_ENV_URL.length) : "";

export const modelEnvValueOf = (kind: ModelEnvValueKind, path: string) =>
  kind === "key" ? MODEL_ENV_KEY : kind === "empty" ? "" : `${MODEL_ENV_URL}${path.trim()}`;

export function modelEnvRowText({ name, value }: { name: string; value: string }, resolve: M) {
  if (modelEnvProblem(name, value) === "value")
    return resolve(msg("T3 Code doesn’t set this value. Use the key, the address or nothing."));
  const error = modelEnvError(name, value, resolve);
  if (error !== null) return error;
  const kind = modelEnvValueKind(value);
  const path = modelEnvPath(value);
  if (kind === "url" && path !== "") return resolve(msg`The gateway’s address, then ${{ path }}`);
  return resolve(MODEL_ENV_VALUE_KINDS.find((entry) => entry.kind === kind)!.label);
}
