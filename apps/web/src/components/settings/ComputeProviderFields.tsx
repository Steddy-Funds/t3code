import {
  COMPUTE_MICROS,
  type ComputeSignIn,
  type ComputeSizeChoice,
  computeSizeLabel,
  computeSizeName,
  computeSizePrice,
} from "@t3tools/client-runtime/state/compute-providers";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  COMPUTE_MACHINE,
  type ComputeProvider,
  type ComputeProviderCheck,
} from "@t3tools/contracts";
import { BoxIcon, ContainerIcon, ExternalLinkIcon, SailboatIcon, ServerIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, useId } from "react";

import { parseAmount } from "../compute/sandbox.logic";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SecretInput } from "./SecretInput";

const KEY_PAGES: Partial<Record<ComputeProvider, string>> = { boat: "https://boat.dev/dashboard" };
const INSTALL_PAGES: Partial<Record<ComputeProvider, string>> = {
  sbx: "https://docs.docker.com/ai/sandboxes/get-started/",
  boat: "https://docs.boat.dev/quickstart",
};

function PageLink({ href, children }: { readonly href: string; readonly children: ReactNode }) {
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      render={<a href={href} target="_blank" rel="noreferrer" />}
    >
      {children}
      <ExternalLinkIcon />
    </Button>
  );
}

export function ComputeInstallLink({ provider }: { readonly provider: ComputeProvider }) {
  const page = INSTALL_PAGES[provider];
  return page ? (
    <PageLink href={page}>
      <T>How to install</T>
    </PageLink>
  ) : null;
}

export function ComputeProviderIcon({
  provider,
  ...props
}: { readonly provider: ComputeProvider } & ComponentProps<typeof BoxIcon>) {
  const Icon =
    provider === "sbx"
      ? ContainerIcon
      : provider === "boat"
        ? SailboatIcon
        : provider === COMPUTE_MACHINE
          ? ServerIcon
          : BoxIcon;
  return <Icon aria-hidden {...props} />;
}

/** What is left to do on a linked machine before it lends anything. */
export function ComputeNotAllowed({ machine }: { readonly machine: string }) {
  const gt = useGT();
  return (
    <p className="text-sm text-muted-foreground">
      {gt`An administrator of ${{ machine }} has to allow this machine: there, in Settings → Compute, under Used by. That appears once a provider is added there.`}
    </p>
  );
}

export const emptyKey: ComputeSignIn = { by: "key", key: "" };
export const signInReady = (signIn: ComputeSignIn) =>
  signIn.by === "machine" || signIn.key.trim() !== "";

/** The two ways to an account: a key, or the one this machine's own command is signed in to. */
export function ComputeSignInField({
  provider,
  machineAccount,
  value,
  disabled,
  onChange,
  onSubmit,
}: {
  readonly provider: ComputeProvider;
  readonly machineAccount: string | undefined;
  readonly value: ComputeSignIn;
  readonly disabled: boolean;
  readonly onChange: (next: ComputeSignIn) => void;
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const keyId = useId();
  const keyPage = KEY_PAGES[provider];
  const field = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
        <SecretInput
          id={keyId}
          size="sm"
          className="min-w-0 flex-1"
          placeholder={gt`Paste the key`}
          aria-label={gt`${{ provider: computeProviderName(provider, m) }} API key`}
          disabled={disabled}
          value={value.by === "key" ? value.key : ""}
          onChange={(event) => onChange({ by: "key", key: event.currentTarget.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && signInReady(value)) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
      </div>
      {keyPage ? (
        <PageLink href={keyPage}>
          <T>Get a key</T>
        </PageLink>
      ) : null}
    </div>
  );
  if (machineAccount === undefined)
    return (
      <div className="grid gap-1.5">
        <label htmlFor={keyId} className="text-xs font-medium text-foreground">
          <T>API key</T>
        </label>
        {field}
      </div>
    );
  return (
    <RadioGroup
      value={value.by}
      disabled={disabled}
      onValueChange={(by) => onChange(by === "machine" ? { by: "machine" } : emptyKey)}
      aria-label={gt`Account`}
    >
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2 text-sm">
          <Radio value="key" />
          <T>API key</T>
        </label>
        {value.by === "key" ? <div className="ps-6">{field}</div> : null}
      </div>
      <label className="flex min-w-0 items-center gap-2 text-sm">
        <Radio value="machine" />
        <span className="shrink-0">
          <T>This machine's sign-in</T>
        </span>
        <span className="min-w-0 truncate text-muted-foreground">{machineAccount}</span>
      </label>
    </RadioGroup>
  );
}

/** What an account answered to a test. */
export function ComputeCheckResult({ check }: { readonly check: ComputeProviderCheck }) {
  const gt = useGT();
  const { account, canStart, startsLeft, hoursLeft } = check;
  const hours = hoursLeft === null ? null : Math.floor(hoursLeft);
  return (
    <p role="status" className="text-sm text-success-foreground">
      {[
        account === undefined ? gt`It works` : gt`Signed in as ${{ account }}`,
        canStart === null
          ? null
          : gt`${plural({ canStart }, { one: part`${{ canStart }} more sandbox can start`, other: part`${{ canStart }} more sandboxes can start` })}`,
        startsLeft === undefined
          ? null
          : gt`${plural({ startsLeft }, { one: part`${{ startsLeft }} start left today`, other: part`${{ startsLeft }} starts left today` })}`,
        hours === null
          ? null
          : gt`${plural({ hours }, { one: part`${{ hours }} hour left`, other: part`${{ hours }} hours left` })}`,
      ]
        .filter((line) => line !== null)
        .join(" · ")}
    </p>
  );
}

export function ComputeSizesField({
  sizes,
  disabled = false,
  onChange,
}: {
  readonly sizes: readonly ComputeSizeChoice[];
  readonly disabled?: boolean;
  readonly onChange: (sizes: readonly ComputeSizeChoice[]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const change = (product: string, next: Partial<ComputeSizeChoice>) =>
    onChange(sizes.map((size) => (size.product === product ? { ...size, ...next } : size)));
  return (
    <ul className="divide-y divide-border/50">
      {sizes.map((size, index) => {
        const name = computeSizeName(index, size.product, m);
        const { product, on, hourlyMicros, typedMicros, unavailable } = size;
        const price = hourlyMicros ?? typedMicros;
        return (
          <li key={product} className="flex min-h-9 items-center gap-3 text-sm">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              {sizes.length > 1 ? (
                <>
                  <Checkbox
                    checked={on}
                    disabled={disabled || (!on && (price === null || unavailable))}
                    onCheckedChange={(next) => change(product, { on: next })}
                  />
                  <span className="w-24 shrink-0 truncate">{name}</span>
                </>
              ) : null}
              <span className="min-w-0 truncate text-muted-foreground">
                {computeSizeLabel(size, m)}
              </span>
            </label>
            {unavailable ? (
              <span className="shrink-0 text-muted-foreground">
                <T>Not in this account's plan</T>
              </span>
            ) : hourlyMicros !== null ? (
              <span className="shrink-0 text-muted-foreground">
                {computeSizePrice(hourlyMicros, m)}
              </span>
            ) : (
              <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                $
                <DraftInput
                  size="sm"
                  className="w-20"
                  inputMode="decimal"
                  disabled={disabled}
                  aria-label={gt`Price of ${{ size: name }} an hour in dollars`}
                  value={typedMicros === null ? "" : String(typedMicros / COMPUTE_MICROS)}
                  onCommit={(text) => {
                    const typed = parseAmount(text, COMPUTE_MICROS, 0);
                    change(product, { typedMicros: typed, on: on && typed !== null });
                  }}
                />
                <T>an hour</T>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A number typed between words, such as `$ [30] until Dec 27`. */
export function ComputeAmountInput({
  value,
  label,
  invalid,
  reason,
  disabled,
  onChange,
}: {
  readonly value: string;
  readonly label: string;
  readonly invalid: boolean;
  /** Why the amount is refused, shown on hover. */
  readonly reason: string;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Input
      size="sm"
      className="w-18"
      inputMode="decimal"
      aria-label={label}
      aria-invalid={invalid || undefined}
      title={invalid ? reason : undefined}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}

export function ComputeError({ children }: { readonly children: ReactNode }) {
  return children ? (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  ) : null;
}

/** After an amount: until when it lasts, or that it starts again every month. */
export function ComputePeriodSelect({
  once,
  monthly,
  disabled,
  onChange,
}: {
  readonly once: string;
  readonly monthly: boolean;
  readonly disabled?: boolean;
  readonly onChange: (monthly: boolean) => void;
}) {
  const gt = useGT();
  const items = [
    { value: false, label: once },
    { value: true, label: gt({ context: "after an amount of money" })`every month` },
  ];
  return (
    <Select
      items={items}
      value={monthly}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" className="w-36" aria-label={gt`How long the limit lasts`}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {items.map(({ value, label }) => (
          <SelectItem key={label} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
