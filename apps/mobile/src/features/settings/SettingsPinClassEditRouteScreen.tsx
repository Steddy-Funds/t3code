import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  canAddPinTag,
  canDeletePinTag,
  canRemind,
  duplicatePinTag,
  replacePinTag,
} from "@t3tools/client-runtime/pin-tag-editor";
import { resolveThreadAlertSound } from "@t3tools/client-runtime/state/thread-notifications";
import {
  MAX_PIN_TAGS,
  PIN_TAG_DESCRIPTION_MAX_LENGTH,
  PIN_TAG_LABEL_MAX_LENGTH,
  type PinTagDefinition,
} from "@t3tools/contracts";
import { type Msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { projectIconColorClassNames } from "../../lib/projectIcon";
import { previewPinSound } from "../pin-sounds/pinSoundPlayer";
import { ThreadGroupIcon } from "../threads/ThreadGroupIcon";
import { PinClassIconFields } from "./components/PinClassIconFields";
import { PinClassScopeNotices } from "./components/PinClassScopeNotices";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  ALERT_LABELS,
  ANIMATION_LABELS,
  COUNT_MODE_LABELS,
  REMIND_LABELS,
  SOUND_LABELS,
} from "./pinClassLabels";
import { deletePinClass } from "./pinClassSettings";
import { PinClassPreview } from "./SettingsPinClassNewRouteScreen";
import { type PinClassScope, usePinClassScope } from "./usePinClassScope";

export function SettingsPinClassEditRouteScreen({
  route,
}: StaticScreenProps<{ readonly slug: string }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const scope = usePinClassScope();
  const { slug } = route.params;
  const definition = scope.classes?.find((candidate) => candidate.slug === slug);
  return (
    <SettingsScreen title={definition?.label ?? gt`Pin class`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <PinClassScopeNotices scope={scope} />
        {definition ? (
          <PinClassEditor key={slug} definition={definition} scope={scope} />
        ) : scope.classes === null ? null : (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`This class was deleted.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function PinClassEditor(props: {
  readonly definition: PinTagDefinition;
  readonly scope: PinClassScope;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { definition, scope } = props;
  const { slug } = definition;
  const [picksIcon, setPicksIcon] = useState(false);
  const disabled = !scope.canEdit;
  const addable = canAddPinTag(scope.classes ?? []);
  const reminds = canRemind(definition);
  const sound = resolveThreadAlertSound("input", definition.sound);
  // Patches the class as it is saved now, so an edit elsewhere to its other fields stays.
  const set = (patch: Partial<PinTagDefinition>) => {
    scope.edit((classes) => {
      const current = classes.find((candidate) => candidate.slug === slug);
      return current === undefined ? classes : replacePinTag(classes, { ...current, ...patch });
    });
  };
  const duplicate = () => {
    let copy: string | undefined;
    scope.edit((classes) => {
      const result = duplicatePinTag(classes, slug);
      copy = result?.slug;
      return result?.catalog ?? classes;
    });
    if (copy !== undefined) navigation.setParams({ slug: copy });
  };
  return (
    <View
      className={cn("gap-5", disabled && "opacity-45")}
      pointerEvents={disabled ? "none" : "auto"}
      accessibilityElementsHidden={disabled}
      importantForAccessibility={disabled ? "no-hide-descendants" : "auto"}
    >
      <View className="gap-3">
        <View className="flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Icon and color`}
            accessibilityState={{ expanded: picksIcon }}
            className={cn(
              "size-12 items-center justify-center rounded-xl active:opacity-70",
              projectIconColorClassNames(definition.color).background,
            )}
            onPress={() => setPicksIcon((open) => !open)}
          >
            <ThreadGroupIcon
              icon={{ kind: "lucide", name: definition.icon, color: definition.color }}
              size={24}
            />
          </Pressable>
          <SavedTextInput
            className="min-h-12 flex-1 rounded-xl px-4 text-base"
            accessibilityLabel={gt`Name`}
            maxLength={PIN_TAG_LABEL_MAX_LENGTH}
            value={definition.label}
            required
            onSave={(label) => set({ label })}
          />
          <IconButton
            icon="doc.on.doc"
            accessibilityLabel={
              addable
                ? gt`Duplicate ${{ label: definition.label }}`
                : gt`Duplicate, ${{ count: MAX_PIN_TAGS }} classes is the limit`
            }
            disabled={!addable}
            onPress={duplicate}
          />
        </View>
        {picksIcon ? <PinClassIconFields value={definition} onChange={set} /> : null}
        <PinClassPreview definition={definition} />
      </View>
      <Field label={gt`Chip counts`}>
        <Segments
          labels={COUNT_MODE_LABELS}
          value={definition.countMode}
          onChange={(countMode) => set({ countMode })}
        />
      </Field>
      <Field
        label={gt`Alert level`}
        footer={gt`Quiet plays nothing. Normal alerts as every thread does. Urgent also keeps the notification open on a computer until you answer. Push notifications on a phone stay the same.`}
      >
        <Segments
          labels={ALERT_LABELS}
          value={definition.alert}
          onChange={(alert) => set({ alert })}
        />
      </Field>
      <SettingsSection>
        <OptionRow
          label={gt`Sound`}
          labels={SOUND_LABELS}
          value={definition.sound}
          onChange={(next) => set({ sound: next })}
          trailing={
            <IconButton
              icon="play.fill"
              accessibilityLabel={gt`Play sound`}
              disabled={sound === null}
              onPress={() => {
                if (sound !== null) void previewPinSound(sound);
              }}
            />
          }
        />
        <OptionRow
          label={gt`Repeat alert`}
          description={
            reminds
              ? gt`Plays the sound again until no thread with this class waits on you.`
              : gt`Needs an alert that is not Quiet and a sound.`
          }
          labels={REMIND_LABELS}
          value={reminds ? definition.remind : "off"}
          disabled={!reminds}
          separated
          onChange={(remind) => set({ remind })}
        />
        <OptionRow
          label={gt`Chip animation`}
          description={gt`Plays on a computer, not on the phone.`}
          labels={ANIMATION_LABELS}
          value={definition.animation}
          separated
          onChange={(animation) => set({ animation })}
        />
        <View className="border-t border-border-subtle">
          <SettingsSwitchRow
            label={gt`Auto-add to filter`}
            subtitle={gt`Opens its chip when a thread waits on you.`}
            value={definition.autoAdd}
            disabled={disabled}
            onValueChange={(autoAdd) => set({ autoAdd })}
          />
        </View>
      </SettingsSection>
      <Field
        label={gt`Description (for agents)`}
        footer={gt`What agents read to pick this class for a thread.`}
      >
        <SavedTextInput
          multiline
          submitBehavior="blurAndSubmit"
          className="min-h-20 rounded-xl px-4 py-3 text-base"
          accessibilityLabel={gt`Description (for agents)`}
          maxLength={PIN_TAG_DESCRIPTION_MAX_LENGTH}
          value={definition.description}
          onSave={(description) => set({ description })}
        />
      </Field>
      {canDeletePinTag(definition) ? (
        <Button
          fullWidth
          tone="danger"
          icon="trash"
          label={gt`Delete ${{ label: definition.label }}`}
          onPress={() =>
            deletePinClass(scope.machines, scope.classes ?? [], definition, m, () =>
              navigation.goBack(),
            )
          }
        />
      ) : (
        <Text textRole="footnote" className="px-4 text-foreground-muted">
          {gt`This class can’t be deleted: every pinned thread starts here.`}
        </Text>
      )}
    </View>
  );
}

function Field(props: {
  readonly label: string;
  readonly footer?: string;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-2">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {props.label}
      </Text>
      {props.children}
      {props.footer ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {props.footer}
        </Text>
      ) : null}
    </View>
  );
}

function optionsOf<Value extends string>(
  labels: Readonly<Record<Value, string | Msg>>,
  m: ReturnType<typeof useMessages>,
) {
  return (Object.keys(labels) as Value[]).map((value) => ({ value, label: m(labels[value]) }));
}

function Segments<Value extends string>(props: {
  readonly labels: Readonly<Record<Value, string | Msg>>;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
}) {
  const m = useMessages();
  return (
    <SegmentedControl
      options={optionsOf(props.labels, m)}
      selected={props.value}
      onSelect={(value) => {
        if (value !== props.value) props.onChange(value);
      }}
    />
  );
}

function OptionRow<Value extends string>(props: {
  readonly label: string;
  readonly description?: string;
  readonly labels: Readonly<Record<Value, string | Msg>>;
  readonly value: Value;
  readonly disabled?: boolean;
  readonly separated?: boolean;
  readonly trailing?: ReactNode;
  readonly onChange: (value: Value) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const value = m(props.labels[props.value]);
  const options = optionsOf(props.labels, m);
  const face = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ label: props.label }}, ${{ value }}`}
      accessibilityHint={props.description}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
    >
      <View className="min-w-0 flex-1 gap-1">
        <Text textRole="body" className="text-foreground">
          {props.label}
        </Text>
        {props.description ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {props.description}
          </Text>
        ) : null}
      </View>
      <Text textRole="footnote" className="shrink text-right text-foreground-muted">
        {value}
      </Text>
      {props.disabled ? null : (
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      )}
    </Pressable>
  );
  return (
    <View
      className={cn("flex-row items-center", props.separated && "border-t border-border-subtle")}
    >
      <View className="min-w-0 flex-1">
        {props.disabled ? (
          face
        ) : (
          <Menu
            actions={options.map((option) => ({
              id: option.value,
              title: option.label,
              state: option.value === props.value ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              const picked = options.find((option) => option.value === nativeEvent.event);
              if (picked && picked.value !== props.value) props.onChange(picked.value);
            }}
          >
            {face}
          </Menu>
        )}
      </View>
      {props.trailing}
    </View>
  );
}

/** Saves when editing ends, and on leaving the page: Android Back only hides the keyboard. */
function SavedTextInput({
  value,
  required = false,
  onSave,
  ...props
}: Omit<AppTextInputProps, "value" | "defaultValue" | "onChangeText" | "onEndEditing"> & {
  readonly value: string;
  readonly required?: boolean;
  readonly onSave: (value: string) => void;
}) {
  const draft = useRef<{ readonly text: string; readonly over: string } | null>(null);
  // Remounts the input over an emptied required text, which shows the saved one again.
  const [restores, setRestores] = useState(0);
  const take = () => {
    const taken = draft.current;
    draft.current = null;
    // A value saved elsewhere meanwhile has already remounted the input over this draft.
    if (taken === null || taken.over !== value) return;
    const next = taken.text.trim().replaceAll(/\s*\n\s*/g, " ");
    if (required && next === "") return "restore" as const;
    if (next !== value) onSave(next);
  };
  const saveOnExit = useEffectEvent(() => {
    take();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the unsent draft to server settings when the field unmounts
  useEffect(() => () => saveOnExit(), []);
  return (
    <AppTextInput
      key={`${restores}:${value}`}
      {...props}
      defaultValue={value}
      onChangeText={(text) => {
        draft.current = { text, over: value };
      }}
      onEndEditing={() => {
        if (take() === "restore") setRestores((count) => count + 1);
      }}
    />
  );
}
