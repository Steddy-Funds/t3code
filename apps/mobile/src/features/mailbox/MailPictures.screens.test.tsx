import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type AssetCreateUrlResult,
  type AssetResource,
  EnvironmentId,
  MailFileHash,
  type MailFileView,
  MailId,
  MailMessageId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { assetEnvironment } from "../../state/assets";
import { environmentSession } from "../../state/session";
import { MailFiles } from "./MailPictures";
import { MailPinsProvider } from "./MailPinsProvider";

const environmentId = EnvironmentId.make("desk");
const mailId = MailId.make("6f1d2c3b-4a59-4e68-8b7a-0c1d2e3f4a5b");
const messageId = MailMessageId.make("00000000-0000-4000-8000-000000000010");
const FIXED_EXPIRES_AT = 1_900_000_000_000;

const shaFor = (index: number) => MailFileHash.make(index.toString(16).padStart(64, "0"));

const fileFor = (index: number, name: string, mimeType: string): MailFileView => ({
  name,
  mimeType,
  bytes: 12_345,
  sha256: shaFor(index),
  state: "here",
});

const messageWith = (files: ReadonlyArray<MailFileView>): AgentMailMessage => ({
  id: messageId,
  seq: 1,
  at: "2026-12-25T12:00:00.000Z",
  by: "agent",
  body: "Check these captures.",
  files,
});

async function renderMail(
  message: AgentMailMessage,
  renderNode: (msg: AgentMailMessage) => ReactNode,
) {
  const registry = AtomRegistry.make();
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  const entry: ConnectionCatalogEntry = {
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "desk",
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map([[environmentId, entry]]),
  });
  holds(
    environmentCatalog.stateAtom(environmentId),
    AsyncResult.success({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
  );
  holds(
    environmentSession.sessionStateAtom(environmentId),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "session",
      },
      scopes: [],
    }),
  );
  holds(
    environmentSession.preparedConnectionValueAtom(environmentId),
    Option.some({
      environmentId,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }) as never,
  );

  const requested: Array<AssetResource> = [];
  const atoms = new Map<string, Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, never>>>();
  const createUrl = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockImplementation(({ input: { resource } }) => {
      const key = JSON.stringify(resource);
      let atom = atoms.get(key);
      if (atom === undefined) {
        requested.push(resource);
        atom = Atom.make(
          AsyncResult.success({
            relativeUrl: `/api/assets/${encodeURIComponent(key)}`,
            expiresAt: FIXED_EXPIRES_AT,
          }),
        );
        atoms.set(key, atom);
      }
      return atom as ReturnType<typeof assetEnvironment.createUrl>;
    });

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <MailPinsProvider
          mailRef={{ environmentId, mailId }}
          machine="desk"
          messages={[message]}
          comments={[]}
          canComment
          onChange={() => true}
        >
          {renderNode(message)}
        </MailPinsProvider>
      </RegistryContext>,
    ),
  );

  return {
    container,
    requested,
    dispose: async () => {
      await act(async () => root.unmount());
      container.remove();
      createUrl.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it("requests small copies for image tiles and loads the original only when opened", async () => {
  const images = Array.from({ length: 80 }, (_, index) =>
    fileFor(index + 1, `shot-${String(index + 1).padStart(2, "0")}.png`, "image/png"),
  );
  const clip = fileFor(81, "walkthrough.mp4", "video/mp4");
  const screen = await renderMail(messageWith([...images, clip]), (message) => (
    <MailFiles message={message} named={new Set()} />
  ));

  try {
    expect(screen.requested).toHaveLength(81);
    const thumbnailShas = screen.requested
      .filter(
        (resource): resource is Extract<AssetResource, { readonly _tag: "mail-file" }> =>
          resource._tag === "mail-file" && resource.variant === "thumbnail",
      )
      .map((resource) => resource.sha256);
    const originalShas = screen.requested
      .filter(
        (resource): resource is Extract<AssetResource, { readonly _tag: "mail-file" }> =>
          resource._tag === "mail-file" && resource.variant === undefined,
      )
      .map((resource) => resource.sha256);

    expect(thumbnailShas).toStrictEqual(images.map((file) => file.sha256));
    expect(originalShas).toStrictEqual([clip.sha256]);

    const firstTile = screen.container.querySelector<HTMLElement>(
      '[aria-label="Open shot-01.png"]',
    );
    expect(firstTile).not.toBeNull();
    await act(async () => {
      firstTile!.click();
    });

    const originalsAfterOpen = screen.requested
      .filter(
        (resource): resource is Extract<AssetResource, { readonly _tag: "mail-file" }> =>
          resource._tag === "mail-file" && resource.variant === undefined,
      )
      .map((resource) => resource.sha256);
    expect(originalsAfterOpen).toStrictEqual([clip.sha256, images[0]!.sha256, images[1]!.sha256]);
  } finally {
    await screen.dispose();
  }
});

it("keeps the original for a single full-width picture", async () => {
  const only = fileFor(1, "solo.png", "image/png");
  const screen = await renderMail(messageWith([only]), (message) => (
    <MailFiles message={message} named={new Set()} />
  ));

  try {
    expect(screen.requested).toStrictEqual([
      {
        _tag: "mail-file",
        mailId,
        sha256: only.sha256,
      },
    ]);
  } finally {
    await screen.dispose();
  }
});
