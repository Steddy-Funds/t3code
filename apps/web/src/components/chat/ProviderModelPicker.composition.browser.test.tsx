import { type MessageRoute, messageRoute } from "@t3tools/client-runtime/provider-outages";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOutage,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { AtomRegistry } from "effect/reactivity";
import { environmentPresentations } from "../../state/presentation";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Choose model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});

const studio = EnvironmentId.make("studio");
const second = ProviderInstanceId.make("codex-two");
const codex = (
  outages: ReadonlyArray<ProviderOutage>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: ["original", "target"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
  outages,
  ...overrides,
});
const signIn: ProviderOutage = {
  kind: "sign_in",
  since: "2026-01-01T00:00:00.000Z",
  message: "401",
};

function OnStudio({
  providers,
  route = null,
  onPick = vi.fn(),
}: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly route?: MessageRoute | null;
  readonly onPick?: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const [registry] = useState(() =>
    AtomRegistry.make({
      initialValues: [
        [
          environmentPresentations.outageMachinesAtom,
          [{ environmentId: studio, label: "studio", connected: true, providers }],
        ],
      ],
    }),
  );
  return (
    <RegistryContext value={registry}>
      <ProviderModelPicker
        environmentId={studio}
        activeInstanceId={instanceId}
        model="original"
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries(providers)}
        messageRoute={route}
        modelOptionsByInstance={
          new Map(
            providers.map((provider) => [
              provider.instanceId,
              provider.models.map(({ slug, name }) => ({ slug, name })),
            ]),
          )
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={onPick}
      />
    </RegistryContext>
  );
}

it("says why a model can't run, on the button and in the list, and still picks it", async () => {
  const onPick = vi.fn();
  await using _screen = await render(<OnStudio providers={[codex([signIn])]} onPick={onPick} />);
  const button = page.getByRole("button", { name: "Choose model" });
  await expect.element(button).toHaveAccessibleDescription(/^Codex is signed out on studio since /);
  await button.click();
  const row = page.getByRole("option", { name: /target/ });
  await expect.element(row.getByText("Signed out")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Codex · Signed out" })).toBeVisible();
  await row.click();
  expect(onPick).toHaveBeenCalledWith(instanceId, "target");
});

it("marks only the model whose budget is used up", async () => {
  await using _screen = await render(
    <OnStudio providers={[codex([{ ...signIn, kind: "key_budget", model: "target" }])]} />,
  );
  const button = page.getByRole("button", { name: "Choose model" });
  await expect.element(button).toHaveAccessibleDescription("");
  await button.click();
  const mark = page.getByText("Key budget used up");
  await expect.element(mark).toBeVisible();
  expect(mark.elements()).toHaveLength(1);
  await expect
    .element(page.getByRole("option", { name: /target/ }).getByText("Key budget used up"))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Codex", exact: true })).toBeVisible();
});

it("marks a model by the instance the user's message runs on", async () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      codex: { driver: ProviderDriverKind.make("codex"), userInstanceId: second },
      [second]: { driver: ProviderDriverKind.make("codex") },
    },
  };
  const named = (outages: ReadonlyArray<ProviderOutage>) =>
    codex(outages, { instanceId: second, displayName: "Codex Two" });
  const shown = (providers: ReadonlyArray<ServerProvider>) => (
    <OnStudio
      key={providers[0]?.outages?.length}
      providers={providers}
      route={messageRoute({ settings, providers }, null, true)}
    />
  );
  await using screen = await render(shown([codex([signIn]), named([])]));
  const button = page.getByRole("button", { name: "Choose model" });
  await expect.element(button).toHaveAccessibleDescription("");
  await button.click();
  await expect.element(page.getByRole("option", { name: /target/ })).toBeVisible();
  expect(page.getByText("Signed out").elements()).toHaveLength(0);
  await expect.element(page.getByRole("button", { name: "Codex", exact: true })).toBeVisible();

  await screen.rerender(shown([codex([]), named([signIn])]));
  await expect
    .element(button)
    .toHaveAccessibleDescription(/^Codex Two is signed out on studio since /);
});
