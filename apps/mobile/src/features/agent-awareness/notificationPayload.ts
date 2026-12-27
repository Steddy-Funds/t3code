function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

export function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

export function encodeMailDeepLink(input: {
  readonly environmentId: string;
  readonly mailId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.mailId.length === 0) {
    return null;
  }
  try {
    return `/mailbox/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.mailId)}`;
  } catch {
    return null;
  }
}

function normalizeMailDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "mailbox") {
    return null;
  }

  try {
    return encodeMailDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      mailId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

export function threadDeepLinkOnScreen(pathname: string): string | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return `/threads/${match[1]}/${match[2]}`;
}

export function mailDeepLinkOnScreen(pathname: string): string | null {
  const scoped = /^\/mailbox\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (scoped?.[1] && scoped[2]) {
    return `/mailbox/${scoped[1]}/${scoped[2]}`;
  }
  const bare = /^\/mailbox\/([^/]+)(?:\/|$)/.exec(pathname);
  if (bare?.[1]) {
    return `/mailbox/${bare[1]}`;
  }
  return null;
}

function mailDeepLinkParts(
  deepLink: string,
): { readonly environmentId: string | null; readonly mailId: string } | null {
  const parts = deepLink.split("/");
  if (parts[0] !== "" || parts[1] !== "mailbox") return null;
  try {
    if (parts.length === 4 && parts[2] && parts[3]) {
      return {
        environmentId: decodeURIComponent(parts[2]),
        mailId: decodeURIComponent(parts[3]),
      };
    }
    if (parts.length === 3 && parts[2]) {
      return {
        environmentId: null,
        mailId: decodeURIComponent(parts[2]),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isSameNotificationDeepLink(
  target: string | null,
  onScreen: string | null,
): boolean {
  if (target === null || onScreen === null) return false;
  if (target === onScreen) return true;
  const targetMail = mailDeepLinkParts(target);
  const screenMail = mailDeepLinkParts(onScreen);
  if (targetMail === null || screenMail === null) return false;
  if (targetMail.mailId !== screenMail.mailId) return false;
  return (
    targetMail.environmentId === null ||
    screenMail.environmentId === null ||
    targetMail.environmentId === screenMail.environmentId
  );
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink) ?? normalizeMailDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  const mailId = data?.mailId;
  if (typeof environmentId === "string" && typeof mailId === "string") {
    return encodeMailDeepLink({ environmentId, mailId });
  }
  return null;
}

export function extractAgentNotificationThreadRef(
  response: unknown,
): { readonly environmentId: string; readonly threadId: string } | null {
  const deepLink = extractAgentNotificationDeepLink(response);
  if (deepLink === null) return null;
  const parts = deepLink.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") return null;
  try {
    const environmentId = decodeURIComponent(parts[2] ?? "");
    const threadId = decodeURIComponent(parts[3] ?? "");
    return environmentId.length > 0 && threadId.length > 0 ? { environmentId, threadId } : null;
  } catch {
    return null;
  }
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}
