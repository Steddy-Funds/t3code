import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import {
  promptSnoozeReasons,
  snoozeReasonAnswer,
} from "@t3tools/client-runtime/state/thread-shelves";
import {
  DEFAULT_SNOOZE_REASONS,
  MAX_SNOOZE_REASON_NOTE_LENGTH,
  SNOOZE_REASON_OTHER_ID,
  type CommandId,
  type EnvironmentId,
  type SnoozeReasonSetting,
  type ThreadId,
  type ThreadSnoozePicker,
  type ThreadSnoozeReason,
} from "@t3tools/contracts";
import { type M, msg, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { restartThreadUndoNoticeExpiry } from "../home/thread-undo-notice";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";

export type SnoozeReasonRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snoozeId: CommandId;
  readonly snoozedUntil: string;
  readonly picker?: ThreadSnoozePicker;
  readonly presetLabel?: string;
};

const TITLE = msg("Why snooze?");
const OTHER_TITLE = msg("What's going on?");

function snoozedUntilText(snoozedUntil: string, now: Date, locale: string, m: M) {
  if (isIndefiniteSnooze(snoozedUntil)) return m(msg("Snoozed until you wake it"));
  const wake = new Date(snoozedUntil);
  const day = (offset: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const time = wake.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  if (wake < day(1)) return m(msg`Snoozed until ${{ time }}`);
  if (wake < day(2)) return m(msg`Snoozed until tomorrow ${{ time }}`);
  const date = wake.toLocaleDateString(
    locale,
    wake < day(7) ? { weekday: "long" } : { month: "short", day: "numeric" },
  );
  return m(msg`Snoozed until ${{ time: `${date} ${time}` }}`);
}

export function SnoozeReasonSheet({ route }: StaticScreenProps<SnoozeReasonRouteParams>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId, snoozeId, snoozedUntil, picker, presetLabel } = route.params;
  const locale = useLocale();
  const [openedAt] = useState(() => new Date());
  const subtitle = snoozedUntilText(snoozedUntil, openedAt, locale, m);
  const recordSnooze = useAtomCommand(orchestrationEnvironment.recordSnooze, {
    reportFailure: false,
  });
  const reasons = promptSnoozeReasons(DEFAULT_SNOOZE_REASONS);
  const [other, setOther] = useState<SnoozeReasonSetting | null>(null);
  const [note, setNote] = useState("");

  // Track submitted state and latest Other draft so swipe-to-dismiss records once without losing text.
  const recordedRef = useRef(false);
  const draftRef = useRef<{ other: SnoozeReasonSetting | null; note: string }>({
    other: null,
    note: "",
  });

  const updateDraft = (nextOther: SnoozeReasonSetting | null, nextNote: string) => {
    draftRef.current = { other: nextOther, note: nextNote };
    setOther(nextOther);
    setNote(nextNote);
  };

  const sendRecord = (reason: ThreadSnoozeReason | null) => {
    if (recordedRef.current) return;
    recordedRef.current = true;
    // Explicit null marks a skipped prompt (vs omitted when no prompt was shown).
    void recordSnooze({
      environmentId,
      input: {
        threadId,
        snoozeId,
        ...(picker === undefined ? {} : { picker }),
        ...(presetLabel === undefined ? {} : { presetLabel }),
        reason,
      },
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the snooze answer (or skip) and restarts the covered Undo timer when the sheet closes
  useEffect(() => {
    return () => {
      const latest = draftRef.current;
      sendRecord(latest.other ? snoozeReasonAnswer(latest.other, latest.note) : null);
      restartThreadUndoNoticeExpiry();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs only on unmount when the sheet closes
  }, []);

  const close = () => {
    sendRecord(other ? snoozeReasonAnswer(other, note) : null);
    navigation.goBack();
  };

  const selectReason = (reason: SnoozeReasonSetting) => {
    if (reason.id === SNOOZE_REASON_OTHER_ID) {
      updateDraft(reason, "");
      return;
    }
    sendRecord(snoozeReasonAnswer(reason));
    navigation.goBack();
  };

  const submitOther = () => {
    if (!other) return;
    sendRecord(snoozeReasonAnswer(other, note));
    navigation.goBack();
  };

  const title = m(other ? OTHER_TITLE : TITLE);
  const content = (
    <ScrollView
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {other ? (
        <View className="gap-3">
          <TextInput
            autoFocus
            multiline
            submitBehavior="blurAndSubmit"
            textAlignVertical="top"
            value={note}
            onChangeText={(nextNote) => updateDraft(other, nextNote)}
            maxLength={MAX_SNOOZE_REASON_NOTE_LENGTH}
            placeholder={gt`Optional note`}
            placeholderTextColorClassName="accent-foreground-muted"
            returnKeyType="done"
            onSubmitEditing={submitOther}
            accessibilityLabel={gt`Snooze reason note`}
            className="min-h-[84px] rounded-xl border border-input-border bg-input px-3.5 py-3 text-base text-foreground"
          />
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={gt({ context: "verb, return to snooze reasons list" })`Back`}
                tone="secondary"
                fullWidth
                onPress={() => updateDraft(null, "")}
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt({ context: "verb, save snooze reason" })`Save`}
                tone="primary"
                fullWidth
                onPress={submitOther}
              />
            </View>
          </View>
        </View>
      ) : (
        <View className="gap-2.5">
          {reasons.map((reason) => (
            <Pressable
              key={reason.id}
              accessibilityRole="button"
              onPress={() => selectReason(reason)}
              className="min-h-12 flex-row items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3"
              style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
            >
              <Text className="shrink text-base font-t3-medium text-foreground">
                {reason.label}
              </Text>
              {reason.id === SNOOZE_REASON_OTHER_ID ? (
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-foreground-muted"
                />
              ) : null}
            </Pressable>
          ))}
        </View>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={title} subtitle={subtitle} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={title} subtitle={subtitle} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
