import { useAtomValue } from "@effect/atom-react";
import {
  MODEL_ENV_DESCRIPTION,
  MODEL_ENV_VALUE_KINDS,
  modelEnvError,
  modelEnvPatch,
  modelEnvPath,
  modelEnvRows,
  modelEnvRowText,
  modelEnvValueOf,
  projectModelEnv,
  withModelEnvVariable,
  withoutModelEnvVariable,
} from "@t3tools/client-runtime/state/model-env";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  type ModelEnv,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

export function ProjectModelEnvSection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { environmentId, id: projectId, workspaceRoot } = props.member;
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const isOffered = config?.environment.capabilities.modelEnv === true && workspaceRoot !== "";
  const fileQuery = useEnvironmentQuery(
    canReadFiles && isOffered
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: workspaceRoot, relativePath: T3_PROJECT_FILE_NAME, allowMissing: true },
        })
      : null,
  );
  const [saving, setSaving] = useState(false);
  if (!config || !isOffered) return null;
  const file =
    fileQuery.data === null || fileQuery.data.exists === false || fileQuery.data.truncated
      ? null
      : parseT3ProjectFile(fileQuery.data.contents);
  const current = projectModelEnv(config.settings, projectId, file);
  const rows = modelEnvRows(current.variables);
  const disabled = !canChange || saving || (fileQuery.data === null && fileQuery.isPending);

  const save = async (modelEnv: ModelEnv | null) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: modelEnvPatch(config.settings, projectId, modelEnv) },
    });
    setSaving(false);
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not save the variables`,
      error instanceof Error ? error.message : gt`An error occurred.`,
    );
  };

  const saveVariable = (name: string, value: string) => {
    const error = modelEnvError(name, value, m);
    if (error !== null) return Dialog.alert(name || gt`Add a variable`, error);
    void save(withModelEnvVariable(current, name, value));
  };

  const askPath = (name: string, value: string) =>
    void Dialog.prompt({
      title: gt`Path after the address (optional)`,
      placeholder: "/v1",
      initialValue: modelEnvPath(value),
      confirmText: gt`Save`,
      onConfirm: (path) => saveVariable(name, modelEnvValueOf("url", path)),
    });

  const valueChoices = (name: string, value: string) =>
    MODEL_ENV_VALUE_KINDS.map(({ kind, label }) => ({
      text: m(label),
      onPress: () =>
        kind === "url" ? askPath(name, value) : saveVariable(name, modelEnvValueOf(kind, "")),
    }));

  const add = () =>
    void Dialog.prompt({
      title: gt`Add a variable`,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- An environment variable's name.
      placeholder: "OPENAI_API_KEY",
      initialValue: "",
      confirmText: gt({ context: "button: go on to the next step" })`Next`,
      onConfirm: (typed) => {
        const name = typed.trim();
        const error =
          modelEnvError(name, "", m) ??
          (Object.hasOwn(current.variables, name)
            ? gt`This project already has ${{ name }}.`
            : null);
        if (error !== null) return Dialog.alert(name || gt`Add a variable`, error);
        void Dialog.choose(name, valueChoices(name, ""));
      },
    });

  return (
    <SettingsSection title={props.title} footer={m(MODEL_ENV_DESCRIPTION)}>
      {rows.map(({ name, value }) => (
        <ListActionRow
          key={name}
          icon="terminal"
          label={name}
          description={modelEnvRowText({ name, value }, m)}
          {...(current.source === "t3.json" ? { detail: T3_PROJECT_FILE_NAME } : {})}
          disabled={disabled}
          onPress={() =>
            void Dialog.choose(name, [
              ...valueChoices(name, value),
              {
                text: gt({ context: "verb, takes a variable out of a list" })`Remove`,
                style: "destructive",
                onPress: () => void save(withoutModelEnvVariable(current, name)),
              },
            ])
          }
        />
      ))}
      <ListActionRow icon="plus" label={gt`Add variable`} disabled={disabled} onPress={add} />
      {current.source === "project" && current.fileHasVariables ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Use ${{ file: T3_PROJECT_FILE_NAME }}`}
          disabled={disabled}
          onPress={() => void save(null)}
        />
      ) : null}
    </SettingsSection>
  );
}
