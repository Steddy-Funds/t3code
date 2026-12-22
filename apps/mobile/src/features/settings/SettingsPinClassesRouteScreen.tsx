import { useNavigation } from "@react-navigation/native";
import { canAddPinTag, movePinTag } from "@t3tools/client-runtime/pin-tag-editor";
import { MAX_PIN_TAGS, type PinTagDefinition } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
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
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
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
            <PinClassRows
              classes={classes}
              editable={canEdit}
              onMove={(slug, toSlug) => scope.edit((current) => movePinTag(current, slug, toSlug))}
              onOpen={(slug) => navigation.navigate("SettingsPinClassEdit", { slug })}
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

function PinClassRows(props: {
  readonly classes: ReadonlyArray<PinTagDefinition>;
  readonly editable: boolean;
  readonly onMove: (slug: string, toSlug: string) => void;
  readonly onOpen: (slug: string) => void;
}) {
  const { classes } = props;
  const [drag, setDrag] = useState<{ readonly slug: string; readonly translation: number } | null>(
    null,
  );
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  // Each drop remounts the rows so the new order and the cleared offsets land in one frame.
  const [drops, setDrops] = useState(0);

  const heightAt = (index: number) => heights[classes[index]?.slug ?? ""] ?? 0;
  // Rows differ in height once a summary wraps, so the drop counts the rows actually passed.
  const dropIndex = (from: number, translation: number) => {
    const step = translation < 0 ? -1 : 1;
    let to = from;
    let left = Math.abs(translation);
    while (classes[to + step] !== undefined && left > heightAt(to + step) / 2) {
      left -= heightAt(to + step);
      to += step;
    }
    return to;
  };
  const dragFrom = drag === null ? -1 : classes.findIndex(({ slug }) => slug === drag.slug);
  const dragTo = drag === null || dragFrom < 0 ? -1 : dropIndex(dragFrom, drag.translation);
  const shiftOf = (index: number) => {
    if (dragFrom < 0) return 0;
    if (index === dragFrom) return drag?.translation ?? 0;
    if (index > dragFrom && index <= dragTo) return -heightAt(dragFrom);
    if (index < dragFrom && index >= dragTo) return heightAt(dragFrom);
    return 0;
  };
  const moveTo = (slug: string, index: number) => {
    const target = classes[index];
    if (target !== undefined && target.slug !== slug) props.onMove(slug, target.slug);
  };
  return classes.map((definition, index) => (
    <PinClassRow
      key={`${definition.slug}:${drops}`}
      definition={definition}
      first={index === 0}
      last={index === classes.length - 1}
      editable={props.editable}
      offset={shiftOf(index)}
      lifted={index === dragFrom}
      onHeight={(height) =>
        setHeights((current) =>
          current[definition.slug] === height ? current : { ...current, [definition.slug]: height },
        )
      }
      onDragStart={() => setDrag({ slug: definition.slug, translation: 0 })}
      onDragMove={(translation) => setDrag({ slug: definition.slug, translation })}
      onDragEnd={(translation, cancelled) => {
        setDrag(null);
        setDrops((count) => count + 1);
        if (!cancelled) moveTo(definition.slug, dropIndex(index, translation));
      }}
      onStep={(direction) => moveTo(definition.slug, index + (direction === "up" ? -1 : 1))}
      onOpen={() => props.onOpen(definition.slug)}
    />
  ));
}

function PinClassRow(props: {
  readonly definition: PinTagDefinition;
  readonly first: boolean;
  readonly last: boolean;
  readonly editable: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translation: number) => void;
  readonly onDragEnd: (translation: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { definition, editable, lifted, offset } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));
  const summary = pinClassSummary(definition, m);
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn(
        "flex-row bg-grouped-card",
        !props.first && !lifted && "border-t border-border-subtle",
        lifted && "shadow-md",
      )}
    >
      {editable ? (
        <SettingsDragHandle
          title={definition.label}
          canMoveUp={!props.first}
          canMoveDown={!props.last}
          onStart={props.onDragStart}
          onMove={props.onDragMove}
          onEnd={props.onDragEnd}
          onStep={props.onStep}
        />
      ) : null}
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
    </Reanimated.View>
  );
}
