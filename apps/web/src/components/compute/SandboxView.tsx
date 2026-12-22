import { computeShortName } from "@t3tools/client-runtime/state/compute";
import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { Button } from "../ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SANDBOX_DURATIONS, UNTIL_STOP } from "./sandbox.logic";

/** A sandbox in a list: its short name, and the full one on hover. */
export function SandboxName({ name }: { readonly name: string }) {
  return (
    <SharedTooltipTrigger label={name} render={<span className="min-w-0 truncate" />}>
      <Var>{computeShortName(name)}</Var>
    </SharedTooltipTrigger>
  );
}

/** A term and what it is, in a `dl` of two columns. */
export function Fact({
  term,
  children,
}: {
  readonly term: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </>
  );
}

/** The first files of `count`. */
export function SandboxFiles({
  files,
  count,
}: {
  readonly files: readonly string[];
  readonly count: number;
}) {
  const gt = useGT();
  if (files.length === 0) return null;
  return (
    <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto font-mono text-xs leading-5">
      {files.map((path) => (
        <li key={path} className="wrap-anywhere">
          <Var>{path}</Var>
        </li>
      ))}
      {count > files.length ? <li>{gt`and ${{ rest: count - files.length }} more`}</li> : null}
    </ul>
  );
}

const focus = (node: HTMLElement | null) => node?.focus();

/** One step of the sandbox dialog. A step opened from another takes the focus its button lost. */
export function SandboxView({
  title,
  description,
  error,
  onBack,
  footer,
  children,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly error: string | null;
  readonly onBack?: (() => void) | undefined;
  readonly footer: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle {...(onBack ? { tabIndex: -1, ref: focus } : {})}>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-4 text-sm">
          {children}
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        {onBack ? (
          <Button variant="outline" size="sm" onClick={onBack}>
            <T context="button, to the previous step">Back</T>
          </Button>
        ) : null}
        {footer}
      </DialogFooter>
    </>
  );
}

/** Labels that need no translation of their own: the browser names hours and days. */
export function useDurationLabel() {
  const locale = useFormattingLocale();
  return (seconds: number) => {
    const days = seconds / 86_400;
    const [value, unit] = Number.isInteger(days) ? [days, "day"] : [seconds / 3600, "hour"];
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(
      value,
    );
  };
}

export function DurationField({
  value,
  onChange,
  maxSeconds = Number.POSITIVE_INFINITY,
  durations,
}: {
  readonly value: number;
  readonly onChange: (seconds: number) => void;
  readonly maxSeconds?: number;
  readonly durations?: readonly number[];
}) {
  const gt = useGT();
  const label = useDurationLabel();
  const offered = durations ?? SANDBOX_DURATIONS.filter((seconds) => seconds <= maxSeconds);
  const items = offered.map((seconds) => ({
    value: seconds,
    label: seconds === UNTIL_STOP ? gt`Until it stops` : label(seconds),
  }));
  return (
    <label className="flex items-center justify-between gap-3">
      <T context="how long something is allowed or reserved">For</T>
      <Select
        items={items}
        value={value}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger size="sm" className="w-40" aria-label={gt`How long`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );
}
