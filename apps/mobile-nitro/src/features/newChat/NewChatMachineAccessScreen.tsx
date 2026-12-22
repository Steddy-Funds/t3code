import { useAtomValue } from "@effect/atom-react";
import {
  COMPUTE_ACCESS_LEVELS,
  type ComputeAccessChoice,
  computeAccessDraft,
  computeAccessDurationLabel,
  computeAccessDurations,
  computeAccessFolders,
  computeAccessLabel,
  computeAccessLevelLabel,
  computeAccessOf,
  computeAccessReach,
} from "@t3tools/client-runtime/state/compute-start-access";
import type { ComputeStartAccess } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNewChatContext } from "./newChatContext.ts";

/** Gives a new thread one machine, from its start, as apps/mobile's NewTaskMachineAccess does. */
export function NewChatMachineAccessScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <MachineAccess draft={draft} />;
}

function MachineAccess(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { accessChoice, accessMachineName, runtimeMode } = useNewChatContext(props.draft);
  const choose = (machineAccess: ComputeStartAccess | undefined) => {
    updateNewChat({ machineAccess });
    navigation.goBack();
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Machine access")) }} />
      {accessChoice === null ? null : accessChoice.problem === undefined &&
        accessChoice.machines.length > 0 ? (
        <MachineAccessForm choice={accessChoice} onChoose={choose} />
      ) : (
        <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
          <Text key="why" fontSize={15} color={theme.secondary} numberOfLines={0}>
            {computeAccessLabel(accessChoice, accessMachineName, runtimeMode, m)}
          </Text>
          <Button
            key="without"
            fullWidth
            label={m(msg("Start without access"))}
            onPress={() => choose(undefined)}
          />
        </ScrollPage>
      )}
    </View>
  );
}

function MachineAccessForm({
  choice,
  onChoose,
}: {
  readonly choice: ComputeAccessChoice;
  readonly onChoose: (access: ComputeStartAccess | undefined) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [draft, setDraft] = useState(() => computeAccessDraft(choice));
  const machine = choice.machines.find(
    ({ environmentId }) => environmentId === draft.environmentId,
  );
  const access = machine ? computeAccessOf(choice, draft) : null;
  const choiceRow = (key: string, title: string, selected: boolean, onPress: () => void) => (
    <GroupedRow
      key={key}
      title={title}
      accessory={
        <Icon
          name={selected ? "checkmark.circle.fill" : "circle"}
          size={22}
          color={selected ? theme.icon : theme.iconMuted}
        />
      }
      onPress={onPress}
    />
  );
  return (
    <ScrollPage lazy gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
      <Text key="hint" fontSize={13} color={theme.secondary} numberOfLines={0}>
        {m(msg("It starts with the thread, and the time counts from then."))}
      </Text>
      <GroupedSection key="machines" title={m(msg("Access to"))}>
        {choice.machines.map(({ environmentId, name }) =>
          choiceRow(environmentId, name, environmentId === draft.environmentId, () => {
            // Folders are paths on one machine.
            if (environmentId !== draft.environmentId)
              setDraft({ ...draft, environmentId, folders: null });
          }),
        )}
      </GroupedSection>
      <GroupedSection key="levels" title={m(msg("What the thread may do there"))}>
        {COMPUTE_ACCESS_LEVELS.map((level) =>
          choiceRow(level, computeAccessLevelLabel(level, m), level === draft.level, () =>
            setDraft({ ...draft, level }),
          ),
        )}
      </GroupedSection>
      <Text
        key="reach"
        fontSize={13}
        color={draft.level === "run" ? theme.danger : theme.secondary}
        numberOfLines={0}
      >
        {computeAccessReach(draft.level, machine?.name ?? "", m)}
      </Text>
      <View key="folders" layout={{ gap: 6 }}>
        <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
          {m(msg("Folders with their full path, one a line"))}
        </Text>
        <View
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
        >
          <TextInput
            // Uncontrolled: another machine brings its own folders.
            key={draft.environmentId ?? ""}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            defaultValue={computeAccessFolders(choice, draft)}
            onTextChanged={({ text }) => setDraft((current) => ({ ...current, folders: text }))}
            layout={{ minHeight: 96 }}
          />
        </View>
      </View>
      <GroupedSection key="durations" title={m(msg("For how long"))}>
        {computeAccessDurations(choice).map((durationMs) =>
          choiceRow(
            String(durationMs),
            computeAccessDurationLabel(durationMs, m),
            durationMs === draft.durationMs,
            () => setDraft({ ...draft, durationMs }),
          ),
        )}
      </GroupedSection>
      <Button
        key="give"
        fullWidth
        tone={draft.level === "run" ? "danger" : "primary"}
        label={
          draft.level === "run" && machine
            ? m(msg`Allow commands on ${{ machine: machine.name }}`)
            : m(msg("Give access"))
        }
        disabled={access === null}
        onPress={() => {
          if (access) onChoose(access);
        }}
      />
      {choice.chosen ? (
        <Button
          key="remove"
          fullWidth
          label={m(msg("Remove access"))}
          onPress={() => onChoose(undefined)}
        />
      ) : null}
    </ScrollPage>
  );
}
