import { useNavigation } from "@react-navigation/native";
import { canAddPinTag, movePinTag } from "@t3tools/client-runtime/pin-tag-editor";
import { MAX_PIN_TAGS, type PinTagDefinition } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { PinClassChip } from "../threads/PinClassChip";
import { PinClassScopeNotices } from "./components/PinClassScopeNotices";
import { PinSoundsSection } from "./components/PinSoundsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsReorderRows } from "./components/SettingsReorderRows";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { pinClassSummary } from "./pinClassLabels";
import { canResetPinClasses, resetPinClasses } from "./pinClassSettings";
import { usePinClassScope } from "./usePinClassScope";

export function SettingsPinClassesRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const scope = usePinClassScope();
  const { classes, canEdit } = scope;
  const addable = classes !== null && canAddPinTag(classes);
  return (
    <SettingsScreen title={gt`Pin classes`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <PinSoundsSection />
        <PinClassScopeNotices scope={scope} />
        {classes === null ? (
          scope.offline.length === 0 && scope.unsupported.length === 0 ? (
            <Text className="px-2 text-base text-foreground-muted">
              {gt`Use the filter above to select a connected environment.`}
            </Text>
          ) : null
        ) : (
          <SettingsSection
            title={
              canEdit ? gt`Drag to reorder · chip and priority order` : gt`Chip and priority order`
            }
            footer={gt`Up to ${{ count: MAX_PIN_TAGS }} classes per machine. Pin always stays: every pinned thread starts there.`}
          >
            <SettingsReorderRows
              items={classes.map((definition) => ({
                id: definition.slug,
                title: definition.label,
                row: (
                  <PinClassRow
                    definition={definition}
                    editable={canEdit}
                    onOpen={() =>
                      navigation.navigate("SettingsPinClassEdit", { slug: definition.slug })
                    }
                  />
                ),
              }))}
              editable={canEdit}
              onMove={(slug, toSlug) => scope.edit((current) => movePinTag(current, slug, toSlug))}
            />
          </SettingsSection>
        )}
        {classes !== null && canEdit ? (
          <View className="gap-2">
            <Button
              fullWidth
              tone="contrast"
              icon="plus"
              label={gt`New class`}
              accessibilityHint={
                addable ? undefined : gt`${{ count: MAX_PIN_TAGS }} classes is the limit`
              }
              disabled={!addable}
              onPress={() => navigation.navigate("SettingsPinClassNew")}
            />
            {canResetPinClasses(classes, scope.differing.length > 0) ? (
              <Button
                fullWidth
                tone="text"
                label={gt`Reset to defaults`}
                onPress={() => resetPinClasses(scope.machines, classes, m)}
              />
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function PinClassRow(props: {
  readonly definition: PinTagDefinition;
  readonly editable: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { definition, editable } = props;
  const summary = pinClassSummary(definition, m);
  return (
    <RowPressable
      accessibilityRole={editable ? "button" : "text"}
      accessibilityLabel={[
        definition.label,
        summary,
        definition.autoAdd ? gt`Auto-add to filter` : null,
      ]
        .filter((part) => part !== null)
        .join(", ")}
      disabled={!editable}
      onPress={props.onOpen}
      className="min-w-0 flex-1"
    >
      <View
        className={cn(
          "min-h-[64px] flex-row items-center gap-2 py-2.5 pr-4",
          !editable && "pl-4",
        )}
      >
        <View className="min-w-0 flex-1 gap-1.5">
          <View className="flex-row items-center gap-2">
            <PinClassChip definition={definition} selected />
            {definition.autoAdd ? (
              <SymbolView
                name="bolt.circle"
                size={16}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            ) : null}
          </View>
          <Text textRole="footnote" className="text-foreground-muted">
            {summary}
          </Text>
        </View>
        {editable ? (
          <SymbolView
            name="chevron.right"
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
          />
        ) : null}
      </View>
    </RowPressable>
  );
}
