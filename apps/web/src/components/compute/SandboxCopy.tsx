import { useAtom, useAtomSet } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { isHostPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { BoxIcon, LaptopIcon } from "lucide-react";
import { lazy, type ReactNode } from "react";

import { useSandboxHostName, useThreadCompute, useOpenThreadSandboxed } from "~/state/compute";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "../ui/empty";
import { FileSurfaceAction } from "../files/fileSurfaceChrome";
import type { FileTabMode } from "~/rightPanelStore";

const SandboxFile = lazy(() => import("./SandboxFile"));
const SandboxFiles = lazy(() =>
  import("./SandboxPanels").then((module) => ({ default: module.SandboxFiles })),
);
const SandboxChanges = lazy(() =>
  import("./SandboxPanels").then((module) => ({ default: module.SandboxChanges })),
);

/** Whether a sandboxed thread's panels show its own machine's files, which the thread never changes. */
const hostCopyAtom = Atom.family((threadKey: string) =>
  Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(`compute:host-copy:${threadKey}`)),
);

interface CopyProps {
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}

function OpenHostCopy({
  threadRef,
  size,
}: Pick<CopyProps, "threadRef"> & { readonly size: "xs" | "sm" | "icon" }) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const machine = useSandboxHostName(environmentId)(environmentId);
  const show = useAtomSet(hostCopyAtom(scopedThreadKey(threadRef)));
  const label = gt`Open ${{ machine }}’s copy`;
  return size === "icon" ? (
    <FileSurfaceAction label={label} onPress={() => show(true)}>
      <LaptopIcon className="size-3.5" />
    </FileSurfaceAction>
  ) : (
    <Button size={size} variant="outline" onClick={() => show(true)}>
      {label}
    </Button>
  );
}

function HostCopy({
  threadRef,
  reason,
  children,
}: CopyProps & { readonly reason?: ReactNode | undefined }) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const machine = useSandboxHostName(environmentId)(environmentId);
  const [shown, setShown] = useAtom(hostCopyAtom(scopedThreadKey(threadRef)));
  return shown ? (
    <>
      <div className="shrink-0 p-2">
        <Alert size="compact" variant="info">
          <BoxIcon aria-hidden />
          <AlertDescription>
            {gt`These are ${{ machine }}’s files. This thread’s are in its sandbox.`}
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="ghost" onClick={() => setShown(false)}>
              <T>Hide</T>
            </Button>
          </AlertAction>
        </Alert>
      </div>
      {children}
    </>
  ) : (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyDescription>
          {reason ?? <T>This thread’s files are in its sandbox.</T>}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <OpenHostCopy threadRef={threadRef} size="sm" />
      </EmptyContent>
    </Empty>
  );
}

interface PanelProps {
  readonly view: "files" | "changes";
  /** Changes when the thread may have changed files. */
  readonly activity: string | null;
  readonly onOpenFile: (path: string, tabMode?: FileTabMode) => void;
  readonly children: ReactNode;
}

/**
 * The files or changes of a thread. A sandboxed thread's come from its sandbox, unless this
 * machine's copy is open. `children` is this machine's.
 */
export function SandboxCopyGate({
  threadRef,
  ...panel
}: PanelProps & { readonly threadRef: ScopedThreadRef | null }) {
  return useOpenThreadSandboxed(threadRef) && threadRef ? (
    <Sandboxed {...panel} threadRef={threadRef} />
  ) : (
    panel.children
  );
}

function Sandboxed({
  threadRef,
  view,
  activity,
  onOpenFile,
  children,
}: PanelProps & CopyProps) {
  const [shown] = useAtom(hostCopyAtom(scopedThreadKey(threadRef)));
  const status = useThreadCompute(threadRef);
  // While it is being made, the sandbox has nothing to show.
  if (shown || !status?.binding) return <HostCopy threadRef={threadRef}>{children}</HostCopy>;
  const panel = {
    threadRef,
    status,
    binding: status.binding,
    activity,
    hostCopy: <OpenHostCopy threadRef={threadRef} size="icon" />,
    elsewhere: <OpenHostCopy threadRef={threadRef} size="xs" />,
  };
  return view === "files" ? (
    <SandboxFiles {...panel} onOpenFile={onOpenFile} />
  ) : (
    <SandboxChanges {...panel} />
  );
}

/**
 * One file tab. A sandboxed thread's file comes from its sandbox, unless this machine's copy is
 * open. `children` is this machine's.
 */
export function SandboxFileOr({
  threadRef,
  path,
  children,
  ...view
}: CopyProps & {
  readonly path: string;
  readonly revision: string | null;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
}) {
  const [shown] = useAtom(hostCopyAtom(scopedThreadKey(threadRef)));
  const status = useThreadCompute(threadRef);
  if (!status?.binding) return children;
  const { binding } = status;
  const there = binding.roots.some((root) => workspaceRelativeFilePath(path, root) !== null);
  const gated = (reason?: ReactNode) => (
    <HostCopy threadRef={threadRef} reason={reason}>
      {children}
    </HostCopy>
  );
  if (!there && (shown || isHostPath(path))) return gated();
  return (
    <SandboxFile
      {...view}
      threadRef={threadRef}
      status={status}
      binding={binding}
      path={there ? path : `${binding.roots[0]}/${path}`}
      missing={there ? null : gated(<T>The sandbox has no such file.</T>)}
      elsewhere={there ? null : <OpenHostCopy threadRef={threadRef} size="xs" />}
    />
  );
}
