import { useAtomValue } from "@effect/atom-react";
import { computeRequestError } from "@t3tools/client-runtime/state/compute";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  projectSavedValues,
  SAVED_VALUES_DESCRIPTION,
} from "@t3tools/client-runtime/state/saved-values";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

/** Values are added on the web and desktop. Here a person can switch one off or remove it. */
export function ProjectSavedValuesSection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { environmentId, id: projectId } = props.member;
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const values = config ? projectSavedValues(config.settings, projectId) : [];
  if (!config || values.length === 0) return null;
  const disabled = !canChange || saving;

  const save = async (
    name: string,
    change: { readonly enabled: boolean } | null,
    noSecret = false,
  ) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          projectSavedValues: { [projectId]: { [name]: change } },
          ...(noSecret && { forgetSavedValues: { [projectId]: [name] } }),
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") return;
    if (isAtomCommandOutcomeUnknown(result))
      return Dialog.alert(props.title, computeRequestError(result, m));
    const error = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not save the change to ${{ name }}`,
      error instanceof Error ? error.message : gt`An error occurred.`,
    );
  };

  return (
    <SettingsSection title={props.title} footer={m(SAVED_VALUES_DESCRIPTION)}>
      {values.map(({ name, enabled }) => (
        <ListRowLayout
          key={name}
          icon={{ ios: "key", android: "lock" }}
          label={name}
          accessory={
            <View className="flex-row items-center gap-3">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove ${{ name }}`}
                disabled={disabled}
                onPress={() =>
                  Dialog.alert(
                    gt`Remove ${{ name }}?`,
                    `${gt`Commands can no longer use it. Also revoke the key where it came from, since a sandbox can still hold a copy. You can add it again on the web or desktop.`}\n\n${gt`T3 Code goes on hiding it, and keeps files that hold it out of saves and pushes, for as long as a sandbox or save can still have it.`}`,
                    [
                      { text: gt`Cancel`, style: "cancel" },
                      {
                        text: gt`Remove, it wasn’t a secret`,
                        onPress: () => void save(name, null, true),
                      },
                      {
                        text: gt({ context: "verb, deletes a saved login or key" })`Remove`,
                        style: "destructive",
                        onPress: () => void save(name, null),
                      },
                    ],
                  )
                }
                className="rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
              >
                <Text className="font-t3-medium text-xs text-danger-foreground">
                  <T context="verb, deletes a saved login or key">Remove</T>
                </Text>
              </Pressable>
              <ThemedSwitch
                accessibilityLabel={gt`Let agents use ${{ name }}`}
                disabled={disabled}
                value={enabled}
                onValueChange={(next) => void save(name, { enabled: next })}
              />
            </View>
          }
        />
      ))}
    </SettingsSection>
  );
}
