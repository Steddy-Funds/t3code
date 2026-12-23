import { BufferSync, sequentialChanges } from "@t3tools/client-runtime/state/code-intel-editing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  CodeBufferSync,
  CodeDocument,
  CodeIntelError,
  EnvironmentId,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Cause from "effect/Cause";
import { useRef } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { codeIntelEnvironment } from "~/state/codeIntel";

import type { CodeIntelFile } from "./useCodeIntelFile";

/** One edit as Pierre's editor reports it: the changes against the text before it, and after. */
export interface CodeEdit {
  readonly text: string;
  readonly changes: ReadonlyArray<{
    readonly start: number;
    readonly range: {
      readonly start: { readonly line: number; readonly character: number };
      readonly end: { readonly line: number; readonly character: number };
    };
    readonly text: string;
  }>;
}

export interface CodeBuffer {
  /** Feeds the server's copy of the unsaved text; call for every change the editor reports. */
  readonly onEdit: (edit: CodeEdit) => void;
  /** The document a request names for `text`: the synced buffer once there is one, else disk. */
  readonly document: (text: string) => CodeDocument;
  /** The server answers about unsaved text: nothing waits for the save. */
  readonly live: () => boolean;
}

const failureReason = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause) as Partial<CodeIntelError> | undefined;
  return typeof error === "object" && error !== null ? error.reason : undefined;
};

/**
 * Keeps the server's copy of the file's unsaved text, for a server new enough to take it.
 * Requests then answer about what is on screen, not on disk.
 */
export function useCodeBuffer(options: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string | null;
  readonly editable: boolean;
  readonly intel: CodeIntelFile;
  /** Text with no file (a composer's ```tsp block): `path` is the name the client gave it. */
  readonly scratch?: boolean;
}): CodeBuffer {
  const { environmentId, cwd, path, editable, intel } = options;
  const scratch = options.scratch === true ? ({ scratch: true } as const) : {};
  // Buffers need code intelligence on for this environment, not a live language server: one not
  // installed, starting or stopped still keeps the text. A server that refuses `syncBuffer`
  // (older than buffers) turns syncing off, and requests go back to asking about disk.
  const usable =
    editable && path !== null && intel.supported && !intel.turnedOff && intel.server !== null;
  const syncRef = useRef<{ readonly key: string; readonly sync: BufferSync } | null>(null);
  const key = `${environmentId}\n${cwd}\n${path ?? ""}`;
  const current = () => (syncRef.current?.key === key ? syncRef.current.sync : null);

  const syncFor = (text: string) => {
    if (!usable || path === null) return null;
    if (current() === null) {
      const send = async (sync: CodeBufferSync, revision: string) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          codeIntelEnvironment.syncBuffer,
          { environmentId, input: { cwd, path, sync, revision, ...scratch } },
          { reportFailure: false, reportDefect: false },
        );
        if (result._tag === "Success") return "synced" as const;
        return failureReason(result.cause) === "stale_buffer"
          ? ("stale" as const)
          : ("off" as const);
      };
      syncRef.current = { key, sync: new BufferSync(text, send) };
    }
    return syncRef.current!.sync;
  };

  return {
    onEdit: (edit) => {
      // A buffer starts with the first edit: the server is sent the whole text after it.
      syncFor(edit.text)?.change(edit.text, sequentialChanges(edit.changes));
    },
    document: (text) => {
      const sync = current();
      if (path !== null && usable && sync !== null && sync.active && sync.started) {
        return { cwd, path, buffer: sync.revisionFor(text), ...scratch };
      }
      // Text with no file has no disk to answer from: the server waits for its sync, or says stale.
      if (options.scratch === true) {
        return { cwd, path: path ?? "", buffer: fileContentRevision(text), scratch: true };
      }
      return { cwd, path: path ?? "", ifRevision: fileContentRevision(text) };
    },
    live: () => {
      const sync = current();
      return usable && sync !== null && sync.active && sync.started;
    },
  };
}
