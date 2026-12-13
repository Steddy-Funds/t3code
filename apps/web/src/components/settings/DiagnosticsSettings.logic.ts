import { processNameFromCommand } from "../nodeResources/processTable/processRows";
import { formatFixed } from "../../lib/formatBytes";

const processNameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  const digits = value >= 10_000 ? 1 : 2;
  const seconds = Number((value / 1_000).toFixed(digits));
  return `${formatFixed(seconds, Number.isInteger(seconds) ? 0 : digits)} s`;
}

export function formatShortProcessName(command: string): string {
  const name = processNameFromCommand(command);
  if (name.length <= 42) return name;
  const end = processNameGraphemes.segment(name).containing(39)?.index ?? 39;
  return `${name.slice(0, end)}...`;
}
