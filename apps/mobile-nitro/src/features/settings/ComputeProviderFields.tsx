import {
  COMPUTE_MICROS,
  type ComputeSizeChoice,
  computeAmount,
  computeAmountReading,
  computeAmountText,
  computeOfferedSizes,
  computeProviderChange,
  computeProviderFailureCopy,
  computeSetUpHolds,
  computeSizeLabel,
  computeSizeName,
  computeSizePrice,
} from "@t3tools/client-runtime/state/compute-providers";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeProvider,
  ComputeProviderEntry,
  ComputeProviders,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Fragment } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { computeProviderRequests, useComputeRequest } from "../../state/compute.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirmAlert, prompt, promptSecret } from "../../ui/uikit.ts";
import { Note, TextBlock, ToggleRow } from "./controls.tsx";

/** In place of a machine's providers until they are here. */
export function ComputeLoading({ error }: { readonly error: string | null }) {
  const m = useMessages();
  return error === null ? (
    <Note>{m(msg("Loading providers"))}</Note>
  ) : (
    <Note tone="danger">{error}</Note>
  );
}

export interface ComputeProviderProps {
  readonly environmentId: EnvironmentId;
  readonly compute: ComputeProviders;
  readonly entry: ComputeProviderEntry;
}

/** Changes one provider, a request at a time. */
export function useComputeProviderChange({ environmentId, compute, entry }: ComputeProviderProps) {
  const m = useMessages();
  const { pending, error, send } = useComputeRequest();
  const requests = computeProviderRequests(environmentId);
  const offered = computeOfferedSizes(entry, compute.setup?.kinds ?? []);
  const signedInBy = entry.setup?.account?.by ?? "machine";
  const ask = <A, E>(
    request: Promise<AtomCommandResult<A, E>>,
    onDone?: (value: A) => void,
    signInBy = signedInBy,
  ) =>
    send(request, onDone, (failure) =>
      computeProviderFailureCopy(failure, entry.provider, signInBy, compute, m),
    );
  return {
    pending: pending || computeSetUpHolds(entry, environmentId, compute),
    error,
    send: ask,
    requests,
    offered,
    save: (
      change: Parameters<typeof computeProviderChange>[3],
      onDone?: (saved: ComputeProviders) => void,
    ) => {
      if (entry.setup)
        void ask(
          requests.saveProvider(computeProviderChange(entry, entry.setup, offered, change)),
          onDone,
          change.account?.by,
        );
    },
  };
}

/** Asks for an amount, and again when what was typed is none or has two readings. */
export function useAskAmount() {
  const m = useMessages();
  const locale = useFormattingLocale();
  return async (question: {
    readonly title: string;
    readonly message?: string;
    /** In base units, of which `unit` make one of what a person types. */
    readonly value: number | null;
    readonly unit: number;
    readonly min: 0 | 1;
    readonly onAmount: (amount: number) => void;
    /** Takes an empty answer, where there may be no amount. */
    readonly onNone?: () => void;
  }) => {
    const { title, message, value, unit, min, onAmount, onNone } = question;
    const confirmTitle = m(msg({ context: "button, save a changed limit" })`Save`);
    const text = await prompt({
      title,
      ...(message !== undefined && { message }),
      initialValue: value === null ? "" : computeAmountText(value / unit, locale),
      confirmText: confirmTitle,
    });
    if (text === undefined) return;
    const amount = computeAmount(text, locale, unit, min);
    const reading = computeAmountReading(text, locale, m);
    if (onNone && text.trim() === "") onNone();
    else if (amount === null)
      alert(title, min === 0 ? m(msg("Type an amount")) : m(msg("Type a number above 0")));
    else if (reading === null || (await confirmAlert({ title, message: reading, confirmTitle })))
      onAmount(amount);
  };
}

/** Asks for a provider's key, which goes straight to the server and is kept nowhere. */
export function useAskKey(provider: ComputeProvider) {
  const m = useMessages();
  return async () => {
    const key = await promptSecret({
      title: m(msg`${{ provider: computeProviderName(provider, m) }} API key`),
      placeholder: m(msg("Paste the key")),
      confirmText: m(msg({ context: "button, save an API key or account" })`Save`),
    });
    return key?.trim() ? key : undefined;
  };
}

export function ComputeSizeRows({
  sizes,
  disabled,
  onChange,
}: {
  readonly sizes: readonly ComputeSizeChoice[];
  readonly disabled: boolean;
  readonly onChange: (sizes: readonly ComputeSizeChoice[]) => void;
}) {
  const m = useMessages();
  const askAmount = useAskAmount();
  const change = (product: string, next: Partial<ComputeSizeChoice>) =>
    onChange(sizes.map((size) => (size.product === product ? { ...size, ...next } : size)));
  return (
    <GroupedSection title={m(msg("Sizes"))}>
      {sizes.map((size, index) => {
        const { product, on, hourlyMicros, typedMicros, unavailable } = size;
        const name = computeSizeName(index, product, m);
        const price = hourlyMicros ?? typedMicros;
        const about = unavailable
          ? m(msg("Not in this account's plan"))
          : price === null
            ? null
            : computeSizePrice(price, m);
        const priceTitle = m(msg`Price of ${{ size: name }} an hour in dollars`);
        return (
          <Fragment key={product}>
            {sizes.length > 1 ? (
              <ToggleRow
                title={name}
                description={[computeSizeLabel(size, m), about].filter(Boolean).join(" · ")}
                value={on}
                disabled={disabled || (!on && (price === null || Boolean(unavailable)))}
                onChange={(next) => change(product, { on: next })}
              />
            ) : (
              <TextBlock title={computeSizeLabel(size, m)} lines={[about]} />
            )}
            {hourlyMicros === null && !unavailable ? (
              <GroupedRow
                title={priceTitle}
                disabled={disabled}
                onPress={() =>
                  void askAmount({
                    title: priceTitle,
                    value: typedMicros,
                    unit: COMPUTE_MICROS,
                    min: 0,
                    onAmount: (micros) => change(product, { typedMicros: micros }),
                    onNone: () => change(product, { typedMicros: null, on: false }),
                  })
                }
              />
            ) : null}
          </Fragment>
        );
      })}
    </GroupedSection>
  );
}
