import {
  COMPUTE_EMPTY_KEY,
  COMPUTE_KEY_PAGES,
  COMPUTE_MICROS,
  type ComputeSignIn,
  type ComputeSizeChoice,
  computeAmount,
  computeAmountReading,
  computeAmountText,
  computeSizeLabel,
  computeSizeName,
  computeSizePrice,
} from "@t3tools/client-runtime/state/compute-providers";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import type { ComputeProvider } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

export const COMPUTE_PROVIDER_SYMBOL: AppSymbolName = "cube";

/** In place of a machine's providers until they are here. */
export function ComputeLoading({ error }: { readonly error: string | null }) {
  const gt = useGT();
  return error === null ? (
    <View accessible accessibilityLabel={gt`Loading providers`} className="items-center py-6">
      <AppActivityIndicator />
    </View>
  ) : (
    <ErrorBanner message={error} />
  );
}

/**
 * A dialog that opens while the keyboard goes keeps Android from telling the app that it went, and
 * the tab bar stays hidden.
 */
const afterKeyboard = (show: () => void) =>
  Platform.OS === "android" ? void KeyboardController.dismiss().then(show) : show();

/** Asks for an amount, and again when what was typed is none or has two readings. */
export function useAskAmount() {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (question: {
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
    const confirmText = gt({ context: "button, save a changed limit" })`Save`;
    void Dialog.prompt({
      title,
      ...(message !== undefined && { message }),
      initialValue: value === null ? "" : computeAmountText(value / unit, locale),
      confirmText,
      keyboardType: "decimal-pad",
      onConfirm: (text) => {
        const amount = computeAmount(text, locale, unit, min);
        const reading = computeAmountReading(text, locale, m);
        if (onNone && text.trim() === "") onNone();
        else if (amount === null)
          afterKeyboard(() =>
            Dialog.alert(title, min === 0 ? gt`Type an amount` : gt`Type a number above 0`),
          );
        else if (reading === null) onAmount(amount);
        else
          afterKeyboard(
            () =>
              void Dialog.confirm({
                title,
                message: reading,
                confirmText,
                onConfirm: () => onAmount(amount),
              }),
          );
      },
    });
  };
}

/** The two ways to an account: a key, or the one this machine's own command is signed in to. */
export function ComputeSignInFields({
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
  /** The keyboard's Done. On Android nothing else closes the keyboard then. */
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const keyPage = COMPUTE_KEY_PAGES[provider];
  return (
    <View className="gap-3">
      {machineAccount === undefined ? null : (
        <SettingsSection>
          <ListChoiceRow
            label={gt`API key`}
            selected={value.by === "key"}
            disabled={disabled}
            onPress={() => {
              if (value.by !== "key") onChange(COMPUTE_EMPTY_KEY);
            }}
          />
          <ListChoiceRow
            label={gt`This machine's sign-in`}
            description={machineAccount}
            selected={value.by === "machine"}
            separated
            disabled={disabled}
            onPress={() => onChange({ by: "machine" })}
          />
        </SettingsSection>
      )}
      {value.by === "key" ? (
        <>
          <SecretTextInput
            accessibilityLabel={gt`${{ provider: computeProviderName(provider, m) }} API key`}
            placeholder={gt`Paste the key`}
            value={value.key}
            editable={!disabled}
            onChangeText={(key) => onChange({ by: "key", key })}
            onSubmitEditing={onSubmit}
          />
          {keyPage ? (
            <Button
              tone="text"
              size="compact"
              label={gt`Get a key`}
              onPress={() => void tryOpenExternalUrl(keyPage, "provider-auth")}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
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
  const gt = useGT();
  const m = useMessages();
  const askAmount = useAskAmount();
  const change = (product: string, next: Partial<ComputeSizeChoice>) =>
    onChange(sizes.map((size) => (size.product === product ? { ...size, ...next } : size)));
  return (
    <SettingsSection title={gt`Sizes`}>
      {sizes.map((size, index) => {
        const { product, on, hourlyMicros, typedMicros, unavailable } = size;
        const name = computeSizeName(index, product, m);
        const price = hourlyMicros ?? typedMicros;
        const about = unavailable
          ? gt`Not in this account's plan`
          : price === null
            ? null
            : computeSizePrice(price, m);
        const priceTitle = gt`Price of ${{ size: name }} an hour in dollars`;
        return (
          <View key={product}>
            {sizes.length > 1 ? (
              <SettingsSwitchRow
                label={name}
                subtitle={[computeSizeLabel(size, m), about].filter(Boolean).join(" · ")}
                value={on}
                disabled={disabled || (!on && (price === null || Boolean(unavailable)))}
                onValueChange={(next) => change(product, { on: next })}
              />
            ) : (
              <ListRowLayout
                label={computeSizeLabel(size, m)}
                {...(about !== null && { description: about })}
              />
            )}
            {hourlyMicros === null && !unavailable ? (
              <ListActionRow
                label={priceTitle}
                disabled={disabled}
                onPress={() =>
                  askAmount({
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
          </View>
        );
      })}
    </SettingsSection>
  );
}
