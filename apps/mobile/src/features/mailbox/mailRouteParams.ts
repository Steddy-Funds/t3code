import type { NavigationState } from "@react-navigation/native";

export interface MailRouteParams {
  readonly environmentId?: string;
  readonly mailId: string;
}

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
