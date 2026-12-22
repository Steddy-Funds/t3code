import { useNavigation } from "@react-navigation/native";
import {
  canAddPinTag,
  newPinTagDefinition,
  pinTagSlugProblem,
  slugFromLabel,
} from "@t3tools/client-runtime/pin-tag-editor";
import { PIN_TAG_LABEL_MAX_LENGTH, PIN_TAG_SLUG_MAX_LENGTH } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { PinClassChip } from "../threads/PinClassChip";
import { PinClassIconFields } from "./components/PinClassIconFields";
import { usePinClassScope } from "./usePinClassScope";

const INPUT_CLASS_NAME = "min-h-12 rounded-xl bg-subtle px-4 text-base";

export function SettingsPinClassNewRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const scope = usePinClassScope();
  const [label, setLabel] = useState("");
  // Null follows the name until the slug is typed over.
  const [typedSlug, setTypedSlug] = useState<string | null>(null);
  const [look, setLook] = useState(() => {
    const { icon, color } = newPinTagDefinition("", "");
    return { icon, color };
  });
  const slug = typedSlug ?? slugFromLabel(label);
  const classes = scope.classes ?? [];
  const problem = pinTagSlugProblem(slug, classes);
  const name = label.trim();
  const draft = { ...newPinTagDefinition(name || gt`New class`, slug), ...look };
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`New pin class`}
          onCancel={() => navigation.goBack()}
          confirm={{
            label: gt({ context: "verb, creates a pin class" })`Add`,
            disabled: !scope.canEdit || problem !== null || name === "" || !canAddPinTag(classes),
            onPress: () => {
              const added = scope.edit((current) =>
                canAddPinTag(current) && pinTagSlugProblem(slug, current) === null
                  ? [...current, draft]
                  : current,
              );
              if (added) navigation.goBack();
            },
          }}
        />
      }
    >
      <PinClassPreview definition={draft} />
      <View className="gap-1.5">
        <Text textRole="footnote" className="px-1 text-foreground-muted">{gt`Name`}</Text>
        <AppTextInput
          autoFocus
          className={INPUT_CLASS_NAME}
          accessibilityLabel={gt`Name`}
          maxLength={PIN_TAG_LABEL_MAX_LENGTH}
          value={label}
          onChangeText={setLabel}
        />
      </View>
      <View className="gap-1.5">
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {gt`Slug · fixed after creation`}
        </Text>
        <AppTextInput
          className={INPUT_CLASS_NAME}
          accessibilityLabel={gt`Slug, fixed after creation`}
          autoCorrect={false}
          autoCapitalize="none"
          maxLength={PIN_TAG_SLUG_MAX_LENGTH}
          value={slug}
          onChangeText={setTypedSlug}
        />
        {problem === "taken" || problem === "invalid" ? (
          <Text
            textRole="footnote"
            accessibilityLiveRegion="polite"
            className="px-1 text-danger-foreground"
          >
            {problem === "taken"
              ? gt`"${{ slug }}" is already a class`
              : gt`Use lowercase letters, numbers and single dashes`}
          </Text>
        ) : null}
      </View>
      <PinClassIconFields
        value={look}
        onChange={(patch) => setLook((current) => ({ ...current, ...patch }))}
      />
    </FitSheet>
  );
}

/** The chip as it sits in the list, then as it looks while it filters. */
export function PinClassPreview(props: {
  readonly definition: Parameters<typeof PinClassChip>[0]["definition"];
}) {
  const gt = useGT();
  return (
    <View
      accessible
      accessibilityLabel={gt`Preview of the ${{ label: props.definition.label }} chip`}
      className="flex-row items-center gap-2"
    >
      <PinClassChip definition={props.definition} count={2} />
      <PinClassChip definition={props.definition} count={2} selected />
    </View>
  );
}
