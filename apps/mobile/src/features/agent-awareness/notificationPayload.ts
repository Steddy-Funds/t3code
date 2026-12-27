function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requestFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  const root = recordFromUnknown(response);
  if (root === null) return null;
  const notification = recordFromUnknown(root.notification) ?? root;
  return recordFromUnknown(notification.request);
}

function triggerPayloadFromRequest(
  request: Record<string, unknown>,
): Record<string, unknown> | null {
  const trigger = recordFromUnknown(request.trigger);
  return trigger === null ? null : recordFromUnknown(trigger.payload);
}

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  const request = requestFromNotificationResponse(response);
  if (request === null) {
    return null;
  }
  const content = recordFromUnknown(request.content);
  const contentData = content === null ? null : recordFromUnknown(content.data);
  const triggerPayload = triggerPayloadFromRequest(request);
  if (contentData !== null && Object.keys(contentData).length > 0) {
    return triggerPayload === null ? contentData : { ...triggerPayload, ...contentData };
  }
  if (triggerPayload !== null) {
    const body = recordFromUnknown(triggerPayload.body);
    return body !== null ? { ...triggerPayload, ...body } : triggerPayload;
  }
  return contentData;
}

export function isRemotePushNotification(notification: unknown): boolean {
  const request = requestFromNotificationResponse(notification);
  if (request === null) return false;
  const trigger = recordFromUnknown(request.trigger);
  if (trigger === null) return false;
  return trigger.type === "push" || recordFromUnknown(trigger.payload) !== null;
}

export interface MailNotificationTarget {
  readonly environmentId: string;
  readonly mailId: string;
  readonly queuedAt?: string;
}

export function extractMailNotificationTarget(response: unknown): MailNotificationTarget | null {
  const data = dataFromNotificationResponse(response);
  if (data === null) return null;
  const queuedAt =
    typeof data.queuedAt === "string" && data.queuedAt.length > 0 ? data.queuedAt : undefined;
  if (
    typeof data.environmentId === "string" &&
    data.environmentId.length > 0 &&
    typeof data.mailId === "string" &&
    data.mailId.length > 0
  ) {
    return {
      environmentId: data.environmentId,
      mailId: data.mailId,
      ...(queuedAt === undefined ? {} : { queuedAt }),
    };
  }
  if (typeof data.deepLink === "string") {
    const normalized = normalizeMailDeepLink(data.deepLink);
    const parts = normalized === null ? null : mailDeepLinkParts(normalized);
    if (parts?.environmentId) {
      return {
        environmentId: parts.environmentId,
        mailId: parts.mailId,
        ...(queuedAt === undefined ? {} : { queuedAt }),
      };
    }
  }
  return null;
}

export interface MailNotificationClear {
  readonly environmentId: string;
  readonly clearedMailIds: ReadonlyArray<string>;
  readonly badge: number | null;
}

export function extractMailNotificationClear(response: unknown): MailNotificationClear | null {
  const data = dataFromNotificationResponse(response);
  if (data === null) return null;
  if (
    typeof data.environmentId !== "string" ||
    data.environmentId.length === 0 ||
    !Array.isArray(data.clearedMailIds)
  ) {
    return null;
  }
  const clearedMailIds = data.clearedMailIds.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  const request = requestFromNotificationResponse(response);
  const triggerPayload = request === null ? null : triggerPayloadFromRequest(request);
  const aps = recordFromUnknown(triggerPayload?.aps ?? data.aps);
  const content = request === null ? null : recordFromUnknown(request.content);
  const rawBadge = aps?.badge ?? content?.badge;
  const badge =
    typeof rawBadge === "number" && Number.isInteger(rawBadge) && rawBadge >= 0 ? rawBadge : null;
  return {
    environmentId: data.environmentId,
    clearedMailIds,
    badge,
  };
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

function extractAgentNotificationThreadRef(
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

export interface AgentNotificationBudgetAlert {
  readonly environmentId: string;
  readonly threadId: string;
  readonly kind: "over" | "late" | "stopped";
  readonly key: string;
  readonly at: string;
  readonly mailbox: string;
}

export function extractAgentNotificationBudgetAlert(
  response: unknown,
): AgentNotificationBudgetAlert | null {
  const thread = extractAgentNotificationThreadRef(response);
  if (thread === null) return null;
  const raw = dataFromNotificationResponse(response)?.budgetAlert;
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as {
    readonly kind?: unknown;
    readonly key?: unknown;
    readonly at?: unknown;
    readonly mailbox?: unknown;
  };
  if (record.kind !== "over" && record.kind !== "late" && record.kind !== "stopped") {
    return null;
  }
  if (
    typeof record.key !== "string" ||
    record.key.length === 0 ||
    typeof record.at !== "string" ||
    !Number.isFinite(Date.parse(record.at)) ||
    typeof record.mailbox !== "string" ||
    record.mailbox.length === 0
  ) {
    return null;
  }
  return {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    kind: record.kind,
    key: record.key,
    at: record.at,
    mailbox: record.mailbox,
  };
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
