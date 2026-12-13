import {
  type CodeDiagnostic,
  type CodeServerState,
  type CodeServerStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";

// Each command waits until the test settles it, so answers can land in any order.
const mocks = vi.hoisted(() => ({
  calls: [] as Array<{
    command: string;
    input: Record<string, unknown>;
    settle: (result: unknown) => void;
  }>,
  scopes: [] as Array<Record<string, (event: KeyboardEvent) => boolean>>,
  setMarkers: vi.fn<(markers: unknown) => void>(),
  focus: vi.fn<(target: unknown) => void>(),
}));

function setup() {
  mocks.calls.length = 0;
  mocks.scopes.length = 0;
  mocks.setMarkers.mockReset();
  mocks.focus.mockReset();
}

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, command: { name: string }, request: never) =>
    new Promise((resolve) => {
      mocks.calls.push({
        command: command.name,
        input: (request as { input: Record<string, unknown> }).input,
        settle: resolve,
      });
    })) as never,
}));
vi.mock(import("~/state/codeIntel"), () => ({
  codeIntelEnvironment: { diagnostics: { name: "diagnostics" } } as never,
}));
vi.mock(import("~/shortcuts/dispatcher"), async (original) => ({
  ...(await original()),
  registerCommands: ((commands: Record<string, (event: KeyboardEvent) => boolean>) => {
    mocks.scopes.push(commands);
    return () => {};
  }) as never,
}));

import type { CodeBuffer } from "./useCodeBuffer";
import { CodeProblemCount, useCodeDiagnostics } from "./useCodeDiagnostics";

const environmentId = EnvironmentId.make("env-diagnostics");
const PATH = "invoices.tsp";
const rev = fileContentRevision;
const DEBOUNCE_MS = 300;

const server = (state: CodeServerState = "ready", diagnostics = true): CodeServerStatus => ({
  languageId: "tsp",
  name: "tsp",
  state,
  libraryRoots: [],
  features: {
    completion: null,
    signatureHelp: null,
    diagnostics,
    semanticTokens: false,
    onTypeFormatting: null,
  },
});

const range = (line: number, from: number, to: number) => ({
  start: { line, character: from },
  end: { line, character: to },
});

const problems: ReadonlyArray<CodeDiagnostic> = [
  { range: range(1, 4, 9), severity: "warning", message: "unused value" },
  { range: range(0, 2, 5), severity: "error", message: "unknown name", source: "tsp" },
];

const noBuffer: CodeBuffer = {
  onEdit: () => {},
  live: () => false,
  document: (text) => ({ cwd: "/repo", path: PATH, ifRevision: rev(text) }),
};

function Viewer(props: { readonly server: CodeServerStatus; readonly text: string }) {
  const surface = useRef<HTMLDivElement>(null);
  const live = useRef(props.text);
  live.current = props.text;
  const found = useCodeDiagnostics({
    environmentId,
    path: PATH,
    active: true,
    text: props.text,
    intel: {
      supported: true,
      servers: [props.server],
      turnedOff: false,
      server: props.server,
      libraryRoot: null,
      libraryCode: false,
      refreshStatus: () => {},
    },
    buffer: noBuffer,
    view: {
      surface: () => surface.current,
      editor: () =>
        ({
          getViewState: () => ({}),
          focus: mocks.focus,
          setMarkers: mocks.setMarkers,
        }) as never,
      anchorAt: () => ({ getBoundingClientRect: () => new DOMRect() }),
      caret: () => ({ line: 0, character: 0 }),
      hint: (_position, message) => {
        if (surface.current) surface.current.dataset.hint = message;
      },
    },
    currentText: () => live.current,
  });
  return (
    <div ref={surface} tabIndex={-1}>
      <CodeProblemCount count={found.count} onNext={found.goToNext} />
    </div>
  );
}

const TEXT = "let a = b\nlet c = 1\n";
const asked = () => mocks.calls.filter((call) => call.command === "diagnostics");

const settle = (index: number, value: unknown) =>
  act(async () => asked()[index]!.settle({ _tag: "Success", value }));

const answerFor = (text: string, diagnostics: ReadonlyArray<CodeDiagnostic> = problems) => ({
  diagnostics,
  truncated: false,
  revision: rev(text),
});

describe("diagnostics", () => {
  it("asks after the debounce and paints the answer's ranges as markers", async () => {
    setup();
    using _timers = fakeTimers();
    await using screen = await render(<Viewer server={server()} text={TEXT} />);

    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1));
    expect(asked()).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(asked()).toHaveLength(1);
    expect(asked()[0]!.input).toMatchObject({
      document: { path: PATH, ifRevision: rev(TEXT) },
    });

    await settle(0, answerFor(TEXT));

    expect(mocks.setMarkers).toHaveBeenLastCalledWith([
      { start: { line: 1, character: 4 }, end: { line: 1, character: 9 }, severity: "warning", message: "unused value" },
      {
        start: { line: 0, character: 2 },
        end: { line: 0, character: 5 },
        severity: "error",
        message: "unknown name",
        source: "tsp",
      },
    ]);
    expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toBe(
      "1 errors, 1 warnings. Go to the next problem",
    );
  });

  it("does not paint an answer for text that is no longer on screen", async () => {
    setup();
    const EDITED = `${TEXT}let d = 2\n`;
    using _timers = fakeTimers();
    await using screen = await render(<Viewer server={server()} text={TEXT} />);
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS));
    expect(asked()).toHaveLength(1);

    await screen.rerender(<Viewer server={server()} text={EDITED} />);
    await settle(0, answerFor(TEXT));
    expect(mocks.setMarkers).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS));
    expect(asked()).toHaveLength(2);
    await settle(1, answerFor(EDITED, [problems[1]!]));
    expect(mocks.setMarkers).toHaveBeenCalledOnce();
  });

  it("clears the markers when the server fails", async () => {
    setup();
    using _timers = fakeTimers();
    await using screen = await render(<Viewer server={server()} text={TEXT} />);
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS));
    await settle(0, answerFor(TEXT));
    expect(mocks.setMarkers).toHaveBeenCalledOnce();
    expect(screen.container.querySelector("button")).not.toBeNull();

    await screen.rerender(<Viewer server={server("failed")} text={TEXT} />);

    expect(mocks.setMarkers).toHaveBeenLastCalledWith([]);
    expect(screen.container.querySelector("button")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2));
    expect(asked()).toHaveLength(1);
  });

  it("asks nothing from a server without diagnostics", async () => {
    setup();
    using _timers = fakeTimers();
    await using _screen = await render(<Viewer server={server("ready", false)} text={TEXT} />);

    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2));

    expect(asked()).toHaveLength(0);
    expect(mocks.setMarkers).not.toHaveBeenCalled();
  });

  it("goes to the first error after the caret on the next-problem command", async () => {
    setup();
    using _timers = fakeTimers();
    await using _screen = await render(<Viewer server={server()} text={TEXT} />);
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS));
    await settle(0, answerFor(TEXT));

    const next = mocks.scopes.at(-1)?.["code.nextProblem"];
    expect(next).toBeDefined();
    await act(async () => void next!(new KeyboardEvent("keydown", { cancelable: true })));

    expect(mocks.focus).toHaveBeenCalledExactlyOnceWith({ lineNumber: 1, character: 2 });
  });
});

describe("CodeProblemCount", () => {
  const count = (errors: number, warnings: number, onNext = vi.fn<() => void>()) =>
    render(<CodeProblemCount count={{ errors, warnings }} onNext={onNext} />);

  it("shows nothing for zero problems", async () => {
    await using screen = await count(0, 0);

    expect(screen.container.textContent).toBe("");
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("shows the error and the warning counts", async () => {
    await using _screen = await count(3, 2);

    const button = page.getByRole("button", { name: "3 errors, 2 warnings. Go to the next problem" });
    await expect.element(button).toHaveTextContent("32");
  });

  it("shows only the kind that has problems", async () => {
    await using screen = await count(0, 4);

    expect(screen.container.textContent).toBe("4");
  });

  it("caps at 99+", async () => {
    await using screen = await count(140, 0);

    expect(screen.container.textContent).toBe("99+");
  });

  it("goes to the next problem when clicked", async () => {
    const onNext = vi.fn<() => void>();
    await using _screen = await count(1, 0, onNext);

    await page.getByRole("button").click();

    expect(onNext).toHaveBeenCalledOnce();
  });
});
