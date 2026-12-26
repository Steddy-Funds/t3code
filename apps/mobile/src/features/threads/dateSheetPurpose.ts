import { msg } from "gt-react-native";

export interface DateSheetProps {
  readonly onClose: () => void;
  readonly onSnooze: (at: string) => void;
  readonly purpose?: "snooze" | "due" | "mail";
  readonly initialDate?: Date;
  readonly onClear?: () => void;
}

export const DATE_SHEET_WORDS = {
  snooze: {
    title: msg("Custom snooze"),
    mode: msg("Snooze mode"),
    date: msg("Snooze until"),
    cancel: msg("Cancel custom snooze"),
    confirm: msg({ context: "verb, confirm button" })`Snooze`,
  },
  due: {
    title: msg({ context: "title, when a thread is due" })`Due date`,
    mode: msg("How to set the due date"),
    date: msg("Due at"),
    cancel: msg("Keep the due date as it is"),
    confirm: msg({ context: "verb, confirm button" })`Save`,
  },
  mail: {
    title: msg("Put off until"),
    mode: msg("Put off until"),
    date: msg("Put off until"),
    cancel: msg("Cancel"),
    confirm: msg("Put off"),
  },
} as const;

export const CLEAR_DUE_DATE = msg({
  context: "button, takes the due date off a thread",
})`No due date`;

export const dateSheetStart = (props: DateSheetProps) =>
  props.initialDate ?? new Date(Date.now() + 3_600_000);
