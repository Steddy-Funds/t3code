import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  projectSavedValues,
  SAVED_VALUES_DESCRIPTION,
} from "@t3tools/client-runtime/state/saved-values";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { Switch } from "./controls.tsx";

/** Values are added on the web and desktop. Here a person can switch one off or remove it. */
export function ProjectSavedValuesSection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { environmentId, id: projectId } = props.member;
  const theme = useTheme();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [saving, setSaving] = useState(false);
  const values = config ? projectSavedValues(config.settings, projectId) : [];
  if (!config || values.length === 0) return null;
  const inert = !canChange || saving;

  const save = async (name: string, change: { readonly enabled: boolean } | null) => {
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId,
        input: { patch: { projectSavedValues: { [projectId]: { [name]: change } } } },
      },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    alert(
      mNow(msg`Could not save the change to ${{ name }}`),
      error instanceof Error ? error.message : mNow(msg("An error occurred.")),
    );
  };

  const remove = (name: string) =>
    void confirmAlert({
      title: m(msg`Remove ${{ name }}?`),
      message: m(
        msg(
          "Commands can no longer use it. Also revoke the key where it came from, since a sandbox can still hold a copy. You can add it again on the web or desktop.",
        ),
      ),
      confirmTitle: m(msg({ context: "verb, deletes a saved login or key" })`Remove`),
      destructive: true,
    }).then((confirmed) => {
      if (confirmed) void save(name, null);
    });

  return (
    <GroupedSection title={props.title} footer={m(SAVED_VALUES_DESCRIPTION)}>
      {values.map(({ name, enabled }) => (
        <GroupedRow
          key={name}
          icon="key"
          title={name}
          accessory={
            <>
              <Pressable
                onPress={() => {
                  if (!inert) remove(name);
                }}
                layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
                style={{ background: theme.card, cornerRadius: 14, opacity: inert ? 0.4 : 1 }}
              >
                <Text fontSize={12} fontWeight="medium" color={theme.danger}>
                  {m(msg({ context: "verb, deletes a saved login or key" })`Remove`)}
                </Text>
              </Pressable>
              <Switch
                value={enabled}
                disabled={inert}
                onChange={(next) => void save(name, { enabled: next })}
              />
            </>
          }
        />
      ))}
    </GroupedSection>
  );
}
