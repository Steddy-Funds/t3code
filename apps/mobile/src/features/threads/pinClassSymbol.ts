import type { AppSymbolName } from "../../components/ui/AppSymbol";

// Pin classes name Lucide icons; native draws the nearest symbol both platforms have.
const SYMBOL_BY_LUCIDE_NAME: Readonly<Record<string, AppSymbolName>> = {
  pin: "pin",
  "pin-off": "pin.slash",
  siren: "exclamationmark.triangle",
  "triangle-alert": "exclamationmark.triangle",
  "alert-triangle": "exclamationmark.triangle",
  "circle-alert": "exclamationmark.circle",
  "alert-circle": "exclamationmark.circle",
  flame: "flame",
  fire: "flame",
  target: "target",
  crosshair: "target",
  "calendar-clock": "calendar.badge.clock",
  calendar: "calendar.badge.clock",
  clock: "clock",
  timer: "timer",
  hourglass: "timer",
  "alarm-clock": "alarm",
  bell: "bell.badge",
  "bell-ring": "bell.badge",
  flag: "flag",
  star: "star.fill",
  tag: "tag",
  bookmark: "tag",
  eye: "eye",
  zap: "bolt.circle",
  bolt: "bolt.circle",
  hammer: "hammer",
  wrench: "wrench.and.screwdriver",
  bot: "robot",
  brain: "brain",
  "check-circle": "checkmark.circle",
  "circle-check": "checkmark.circle",
  search: "magnifyingglass",
  link: "link",
  house: "house",
  home: "house",
  cloud: "cloud",
  terminal: "terminal",
  moon: "moon",
};

export function pinClassSymbol(lucideName: string): AppSymbolName {
  return SYMBOL_BY_LUCIDE_NAME[lucideName] ?? "pin";
}
