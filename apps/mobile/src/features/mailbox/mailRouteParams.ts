import type { NavigationState } from "@react-navigation/native";

export type MailRouteParams = {
  readonly environmentId?: string;
  readonly mailId: string;
};

export function selectedMailKeyOf(params: object | undefined): string | null {
  if (params === undefined || !("mailId" in params) || typeof params.mailId !== "string") {
    return null;
  }
  const environmentId =
    "environmentId" in params && typeof params.environmentId === "string"
      ? params.environmentId
      : "";
  return `${environmentId}:${params.mailId}`;
}

export function selectedMailKey(state: NavigationState): string | null {
  const route = state.routes.findLast((candidate) => candidate.name === "Mail");
  return selectedMailKeyOf(route?.params);
}

export function isSelectedMailKey(
  selectedKey: string | null,
  environmentId: string,
  mailId: string,
): boolean {
  return selectedKey === `${environmentId}:${mailId}` || selectedKey === `:${mailId}`;
}

export function selectedMailIdFor(
  selectedKey: string | null,
  environmentId: string,
): string | null {
  if (selectedKey === null) return null;
  if (selectedKey.startsWith(`${environmentId}:`))
    return selectedKey.slice(environmentId.length + 1);
  if (selectedKey.startsWith(":")) return selectedKey.slice(1);
  return null;
}

export function isShowingMail(
  state: Pick<NavigationState, "index" | "routes"> | undefined,
  mail: { readonly environmentId: string; readonly mailId: string },
): boolean {
  const top = state?.routes[state.index];
  if (top?.name !== "Mail") return false;
  const params = top.params as Partial<MailRouteParams> | undefined;
  if (params?.mailId !== mail.mailId) return false;
  return params.environmentId === undefined || params.environmentId === mail.environmentId;
}
