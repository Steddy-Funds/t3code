import { createContext, use } from "react";

import { DEFAULT_LOCALE } from "./locales";

export const FormattingLocaleContext = createContext(DEFAULT_LOCALE);

let shown: string | undefined;

export function noteShownFormattingLocale(locale: string): void {
  shown = locale;
}

export function shownFormattingLocale(): string | undefined {
  return shown;
}

export function useFormattingLocale(): string {
  return use(FormattingLocaleContext);
}
