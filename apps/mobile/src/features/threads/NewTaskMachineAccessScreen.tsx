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
import { useNavigation } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNewTaskFlow } from "./new-task-flow-provider";

/** Gives a new thread one machine, from its start. */
export function NewTaskMachineAccessRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { accessChoice, accessMachineName, runtimeMode, setMachineAccess } = useNewTaskFlow();
  const choose = (access: ComputeStartAccess | undefined) => {
    setMachineAccess(access);
    navigation.goBack();
  };
  return (
    <View className="flex-1 bg-sheet" collapsable={false}>
      <AppBar title={gt`Machine access`} hideBottomBorder onBack={() => navigation.goBack()} />
      <ScreenContent>
        <ScreenScrollView
          automaticallyAdjustKeyboardInsets
          automaticallyAdjustsScrollIndicatorInsets
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            gap: 24,
            paddingBottom: Math.max(insets.bottom, 16) + 16,
            paddingHorizontal: 16,
            paddingTop: 16,
          }}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
        >
          {accessChoice === null ? null : accessChoice.problem === undefined &&
            accessChoice.machines.length > 0 ? (
            <MachineAccessForm choice={accessChoice} onChoose={choose} />
          ) : (
            <>
              <Text className="text-foreground-muted">
                {computeAccessLabel(accessChoice, accessMachineName, runtimeMode, m)}
              </Text>
              <Button
                fullWidth
                label={gt`Start without access`}
                onPress={() => choose(undefined)}
              />
            </>
          )}
        </ScreenScrollView>
      </ScreenContent>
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
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(() => computeAccessDraft(choice));
  const machine = choice.machines.find(
    ({ environmentId }) => environmentId === draft.environmentId,
  );
  const access = machine ? computeAccessOf(choice, draft) : null;
  return (
    <>
      <Text textRole="footnote" className="px-1 text-foreground-muted">
        <T>It starts with the thread, and the time counts from then.</T>
      </Text>
      <ListSection title={gt`Access to`}>
        {choice.machines.map(({ environmentId, name }, index) => (
          <ListChoiceRow
            key={environmentId}
            label={name}
            selected={environmentId === draft.environmentId}
            separated={index > 0}
            // Folders are paths on one machine.
            onPress={() => {
              if (environmentId !== draft.environmentId)
                setDraft({ ...draft, environmentId, folders: null });
            }}
          />
        ))}
      </ListSection>
      <View className="gap-2">
        <ListSection title={gt`What the thread may do there`}>
          {COMPUTE_ACCESS_LEVELS.map((level, index) => (
            <ListChoiceRow
              key={level}
              label={computeAccessLevelLabel(level, m)}
              selected={level === draft.level}
              separated={index > 0}
              onPress={() => setDraft({ ...draft, level })}
            />
          ))}
        </ListSection>
        <Text
          textRole="footnote"
          accessibilityLiveRegion="polite"
          className={
            draft.level === "run" ? "px-4 text-danger-foreground" : "px-4 text-foreground-muted"
          }
        >
          {computeAccessReach(draft.level, machine?.name ?? "", m)}
        </Text>
      </View>
      <View className="gap-1.5">
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          <T>Folders with their full path, one a line</T>
        </Text>
        <AppTextInput
          multiline
          className="min-h-24 rounded-xl bg-subtle px-4 py-3 text-base"
          accessibilityLabel={gt`Folders with their full path, one a line`}
          autoCapitalize="none"
          autoCorrect={false}
          value={computeAccessFolders(choice, draft)}
          onChangeText={(folders) => setDraft({ ...draft, folders })}
        />
      </View>
      <ListSection title={gt`For how long`}>
        {computeAccessDurations(choice).map((durationMs, index) => (
          <ListChoiceRow
            key={durationMs}
            label={computeAccessDurationLabel(durationMs, m)}
            selected={durationMs === draft.durationMs}
            separated={index > 0}
            onPress={() => setDraft({ ...draft, durationMs })}
          />
        ))}
      </ListSection>
      <View className="gap-3">
        <Button
          fullWidth
          tone={draft.level === "run" ? "danger" : "primary"}
          label={
            draft.level === "run" && machine
              ? gt`Allow commands on ${{ machine: machine.name }}`
              : gt`Give access`
          }
          disabled={access === null}
          onPress={() => {
            if (access) onChoose(access);
          }}
        />
        {choice.chosen ? (
          <Button fullWidth label={gt`Remove access`} onPress={() => onChoose(undefined)} />
        ) : null}
      </View>
    </>
  );
}
