import { type CodeServerStatus, EnvironmentId } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; input: Record<string, unknown> }>,
  /** Set: `syncBuffer` is refused with this cause, as by a server older than buffers. */
  refusal: null as unknown,
}));

function setup() {
  mocks.calls.length = 0;
  mocks.refusal = null;
}

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, command: { name: string }, input: never) => {
    mocks.calls.push({ command: command.name, input });
    return Promise.resolve(
      mocks.refusal === null
        ? { _tag: "Success", value: {} }
        : { _tag: "Failure", cause: mocks.refusal },
    );
  }) as never,
}));
vi.mock(import("~/state/codeIntel"), () => ({
  codeIntelEnvironment: {
    // `syncBuffer` is not client-guarded, so its permission is granted to any reader: commandPermissions.test.ts.
    syncBuffer: { name: "syncBuffer", permissionAtom: () => Atom.make(true) },
  } as never,
}));

import { useCodeBuffer } from "./useCodeBuffer";

const environmentId = EnvironmentId.make("env-buffer");
const CWD = "/repo";
const PATH = "invoices.tsp";
const TEXT = "model Invoice {}\n";
const rev = fileContentRevision;

const server = (
  withFeatures = true,
  state: CodeServerStatus["state"] = "ready",
): CodeServerStatus => ({
  languageId: "tsp",
  name: "tsp",
  state,
  libraryRoots: [],
  ...(withFeatures
    ? {
        features: {
          completion: null,
          signatureHelp: null,
          diagnostics: true,
          semanticTokens: false,
          onTypeFormatting: null,
        },
      }
    : {}),
});

function Probe(props: {
  readonly server: CodeServerStatus | null;
  readonly editable?: boolean;
  readonly supported?: boolean;
  readonly turnedOff?: boolean;
}) {
  const [shown, setShown] = useState("");
  const buffer = useCodeBuffer({
    environmentId,
    cwd: CWD,
    path: PATH,
    editable: props.editable ?? true,
    intel: {
      supported: props.supported ?? true,
      servers: props.server === null ? [] : [props.server],
      turnedOff: props.turnedOff ?? false,
      server: props.server,
      libraryRoot: null,
      libraryCode: false,
      refreshStatus: () => {},
    },
  });
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          buffer.onEdit({
            text: TEXT,
            changes: [
              {
                start: 0,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                text: TEXT,
              },
            ],
          })
        }
      >
        Edit
      </button>
      <button
        type="button"
        onClick={() =>
          setShown(JSON.stringify({ document: buffer.document(TEXT), live: buffer.live() }))
        }
      >
        Show
      </button>
      <output aria-label="Result">{shown}</output>
    </div>
  );
}

const shown = () =>
  JSON.parse(page.getByLabelText("Result").element().textContent ?? "null") as {
    document: unknown;
    live: boolean;
  };

async function editThenShow() {
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Show" }).click();
}

describe("useCodeBuffer", () => {
  it("sends the whole text on the first edit, for any reader, and then names the server's buffer", async () => {
    setup();
    await using _screen = await render(<Probe server={server()} />);
    await page.getByRole("button", { name: "Show" }).click();
    expect(shown()).toEqual({
      document: { cwd: CWD, path: PATH, ifRevision: rev(TEXT) },
      live: false,
    });
    expect(mocks.calls).toHaveLength(0);

    await editThenShow();

    expect(mocks.calls).toHaveLength(1);
    expect(mocks.calls[0]).toEqual({
      command: "syncBuffer",
      input: {
        environmentId,
        input: { cwd: CWD, path: PATH, sync: { _tag: "open", text: TEXT }, revision: rev(TEXT) },
      },
    });
    expect(shown()).toEqual({
      document: { cwd: CWD, path: PATH, buffer: rev(TEXT) },
      live: true,
    });
  });

  // A language server not running yet has no features, but the buffer does not need one: a
  // prediction or the first completion asks about the text on screen, not the saved file.
  it.each(["unavailable", "starting", "stopped"] as const)(
    "syncs with no live language server (%s), and later requests name the buffer",
    async (state) => {
      setup();
      await using _screen = await render(<Probe server={server(false, state)} />);

      await editThenShow();

      expect(mocks.calls.map((call) => call.command)).toEqual(["syncBuffer"]);
      expect(shown()).toEqual({
        document: { cwd: CWD, path: PATH, buffer: rev(TEXT) },
        live: true,
      });
    },
  );

  it("stops syncing once the server refuses syncBuffer, and asks about disk again", async () => {
    setup();
    mocks.refusal = Cause.die("Unknown request tag: codeIntel.syncBuffer");
    await using _screen = await render(<Probe server={server(false, "stopped")} />);

    await editThenShow();
    await page.getByRole("button", { name: "Show" }).click();

    expect(shown()).toEqual({
      document: { cwd: CWD, path: PATH, ifRevision: rev(TEXT) },
      live: false,
    });
    await page.getByRole("button", { name: "Edit" }).click();
    expect(mocks.calls).toHaveLength(1);
  });

  it.each([
    { name: "no server", server: null, editable: true, supported: true, turnedOff: false },
    {
      name: "a file that cannot be edited",
      server: server(),
      editable: false,
      supported: true,
      turnedOff: false,
    },
    {
      name: "a server older than code intelligence",
      server: server(),
      editable: true,
      supported: false,
      turnedOff: false,
    },
    {
      name: "code intelligence turned off",
      server: server(),
      editable: true,
      supported: true,
      turnedOff: true,
    },
  ])("syncs nothing for $name", async ({ server: forFile, editable, supported, turnedOff }) => {
    setup();
    await using _screen = await render(
      <Probe server={forFile} editable={editable} supported={supported} turnedOff={turnedOff} />,
    );

    await editThenShow();

    expect(mocks.calls).toHaveLength(0);
    expect(shown().live).toBe(false);
  });
});
