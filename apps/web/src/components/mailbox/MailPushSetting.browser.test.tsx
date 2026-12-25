import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type {
  MailPushAvailability,
  MailPushBrowserSubscription,
  MailPushSubscribeOutcome,
} from "../../mailboxPush";

const allowed = Atom.make(true);
const denied = Atom.make(false);

const mocks = vi.hoisted(() => ({
  availability: { available: true } as MailPushAvailability,
  subscription: null as MailPushBrowserSubscription | null,
  permitted: true,
  subscribeOutcome: {
    status: "subscribed",
    endpoint: "https://web.push.apple.com/Q1",
  } as MailPushSubscribeOutcome,
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  pushKeyResult: { _tag: "Success" as const, value: { publicKey: "BTestKey" } },
  subscribeResult: { _tag: "Success" as const, value: undefined },
  unsubscribeResult: { _tag: "Success" as const, value: undefined },
}));

vi.mock(import("../../mailboxPush"), async () => ({
  mailboxPushKeyCommand: { label: "mailbox:push-key", permissionAtom: () => allowed },
  mailboxPushSubscribeCommand: {
    label: "mailbox:push-subscribe",
    permissionAtom: () => (mocks.permitted ? allowed : denied),
  },
  mailboxPushUnsubscribeCommand: {
    label: "mailbox:push-unsubscribe",
    permissionAtom: () => (mocks.permitted ? allowed : denied),
  },
  getMailPushAvailability: () => mocks.availability,
  getMailPushSubscription: async () => mocks.subscription,
  subscribeMailPush: (input: Parameters<typeof mocks.subscribe>[0]) => mocks.subscribe(input),
  unsubscribeMailPush: (input: Parameters<typeof mocks.unsubscribe>[0]) => mocks.unsubscribe(input),
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) => {
    if (command.label === "mailbox:push-key") return async () => mocks.pushKeyResult;
    if (command.label === "mailbox:push-subscribe") return async () => mocks.subscribeResult;
    return async () => mocks.unsubscribeResult;
  }) as never,
}));

vi.mock(import("../settings/settingsLayout"), () => ({
  SettingsRow: (({
    title,
    status,
    control,
  }: {
    title: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {status ? <div data-testid="status">{status}</div> : null}
      {control}
    </div>
  )) as never,
}));

import { MailPushSetting } from "./MailPushSetting";

const ENV_ID = "env-1" as EnvironmentId;

function setup(overrides?: {
  readonly availability?: MailPushAvailability;
  readonly subscription?: MailPushBrowserSubscription | null;
  readonly permitted?: boolean;
}) {
  mocks.availability = overrides?.availability ?? { available: true };
  mocks.subscription = overrides?.subscription ?? null;
  mocks.permitted = overrides?.permitted ?? true;
  mocks.subscribe.mockReset().mockImplementation(async () => mocks.subscribeOutcome);
  mocks.unsubscribe.mockReset().mockResolvedValue({ unsubscribed: true });
}

describe("MailPushSetting", () => {
  it.each([
    ["no_https", "Open T3 Code over HTTPS to turn on notifications."],
    ["not_home_screen", "Add T3 Code to your Home Screen, then open it from there."],
    [
      "permission_denied",
      "Notifications are blocked. Allow them in your browser or system settings.",
    ],
    ["unsupported", "This browser doesn't support push notifications."],
  ] as const)("keeps the switch disabled and explains %s", async (reason, expectedText) => {
    setup({ availability: { available: false, reason } });
    await using screen = await render(<MailPushSetting environmentId={ENV_ID} />);

    await expect.element(screen.getByRole("switch", { name: "Notify me" })).toBeDisabled();
    await expect.element(screen.getByText(expectedText)).toBeVisible();
  });

  it("shows no extra status text when available and toggles subscribe and unsubscribe", async () => {
    setup();
    await using screen = await render(<MailPushSetting environmentId={ENV_ID} />);
    const toggle = screen.getByRole("switch", { name: "Notify me" });

    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    expect(screen.getByTestId("status").query()).toBeNull();

    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    expect(mocks.subscribe).toHaveBeenCalledTimes(1);

    await userEvent.click(toggle);
    await expect.element(toggle).not.toBeChecked();
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("disables the switch when the connection lacks operate permission", async () => {
    setup({ permitted: false });
    await using screen = await render(<MailPushSetting environmentId={ENV_ID} />);

    await expect.element(screen.getByRole("switch", { name: "Notify me" })).toBeDisabled();
    await expect
      .element(screen.getByText("This connection can't change notifications on this machine."))
      .toBeVisible();
  });
});
