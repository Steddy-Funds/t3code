import { canRemind } from "@t3tools/client-runtime/pin-tag-editor";
import type {
  PinTagAlert,
  PinTagAnimation,
  PinTagCountMode,
  PinTagDefinition,
  PinTagRemind,
  PinTagSound,
} from "@t3tools/contracts";
import { type M, msg, type Msg } from "gt-react-native";

export const COUNT_MODE_LABELS = {
  attention: msg({ context: "pin class chip count mode" })`Waiting on me`,
  working: msg({ context: "pin class chip count mode" })`Working`,
  total: msg({ context: "pin class chip count mode" })`All`,
} satisfies Record<PinTagCountMode, string | Msg>;

export const ALERT_LABELS = {
  quiet: msg({ context: "pin class alert level" })`Quiet`,
  normal: msg({ context: "pin class alert level" })`Normal`,
  urgent: msg({ context: "pin class alert level" })`Urgent`,
} satisfies Record<PinTagAlert, string | Msg>;

export const ANIMATION_LABELS = {
  none: msg({ context: "pin class chip animation" })`None`,
  pop: msg({ context: "pin class chip animation" })`Pop`,
  ring: msg({ context: "pin class chip animation" })`Ring`,
} satisfies Record<PinTagAnimation, string | Msg>;

export const SOUND_LABELS = {
  default: msg({ context: "pin class alert sound" })`Default`,
  none: msg({ context: "pin class alert sound" })`None`,
  chime: msg({ context: "pin class alert sound" })`Chime`,
  bell: msg({ context: "pin class alert sound" })`Bell`,
  alarm: msg({ context: "pin class alert sound" })`Alarm`,
  knock: msg({ context: "pin class alert sound" })`Knock`,
} satisfies Record<PinTagSound, string | Msg>;

export const REMIND_LABELS = {
  off: msg({ context: "pin class repeat alert" })`Off`,
  "2m": msg({ context: "pin class repeat alert" })`Every 2 min`,
  "5m": msg({ context: "pin class repeat alert" })`Every 5 min`,
  "10m": msg({ context: "pin class repeat alert" })`Every 10 min`,
} satisfies Record<PinTagRemind, string | Msg>;

/** One line per class in the list: what its chip counts and how it alerts. */
export function pinClassSummary(definition: PinTagDefinition, m: M): string {
  const { alert, countMode, remind, sound } = definition;
  return [
    m(COUNT_MODE_LABELS[countMode]),
    m(ALERT_LABELS[alert]),
    alert === "quiet" || sound === "default"
      ? null
      : sound === "none"
        ? m(msg("No sound"))
        : m(SOUND_LABELS[sound]),
    canRemind(definition) && remind !== "off" ? m(REMIND_LABELS[remind]) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}
