import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import { type Msg, useGT, useMessages } from "gt-react-native";
import type { ComponentType, ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { useOpenThreadSandboxed, useThreadCompute } from "../../state/compute";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { SandboxChanges, SandboxFile, SandboxFiles } from "./sandbox-files";

/** Open until the thread's last files or changes screen closes. */
const hostCopyAtom = Atom.family((threadKey: string) =>
  Atom.make(false).pipe(Atom.withLabel(`mobile-compute:host-copy:${threadKey}`)),
);

interface ThreadScreenProps {
  readonly route: {
    readonly params: {
      readonly environmentId: string;
      readonly threadId?: string;
      readonly path?: string[];
      readonly line?: string;
    };
  };
}

type SandboxedView = "files" | "file" | "changes";

/**
 * A screen that reads the thread's files from its own machine. A sandboxed thread's are not there,
 * so its sandbox's `view` takes the screen's place until a tap opens it.
 */
export function behindSandbox<Props extends ThreadScreenProps>(
  Screen: ComponentType<Props>,
  title: string | Msg,
  view: SandboxedView,
) {
  return function BehindSandbox(props: Props) {
    const { environmentId, threadId, path = [], line } = props.route.params;
    return threadId === undefined ? (
      <Screen {...props} />
    ) : (
      <HostCopy
        threadRef={{
          environmentId: EnvironmentId.make(environmentId),
          threadId: ThreadId.make(threadId),
        }}
        title={title}
        view={view}
        path={path.join("/")}
        line={Number(line) || null}
      >
        <Screen {...props} />
      </HostCopy>
    );
  };
}

/** At the bottom: the screen it is under draws its own bar at the top. */
function HostCopyNotice({
  machine,
  view,
  onHide,
}: {
  readonly machine: string;
  readonly view: SandboxedView;
  readonly onHide: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const searchInset = useSearchToolbarInset(view === "files" ? {} : undefined);
  return (
    <View
      className="flex-row items-center gap-3 border-t border-border bg-card pt-3"
      style={{
        paddingLeft: insets.left + 16,
        paddingRight: insets.right + 16,
        paddingBottom: Math.max(insets.bottom + searchInset, 12),
      }}
    >
      <AppText textRole="footnote" className="min-w-0 flex-1 text-foreground">
        {gt`These are ${{ machine }}’s files. This thread’s are in its sandbox.`}
      </AppText>
      <Button size="compact" label={gt`Hide`} onPress={onHide} />
    </View>
  );
}

function HostCopy({
  threadRef,
  title,
  view,
  path,
  line,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string | Msg;
  readonly view: SandboxedView;
  readonly path: string;
  readonly line: number | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const sandboxed = useOpenThreadSandboxed(threadRef);
  const status = useThreadCompute(threadRef);
  const [shown, setShown] = useAtom(hostCopyAtom(scopedThreadKey(threadRef)));
  const machine =
    useAtomValue(environmentIdentitiesAtom).find(
      ({ environmentId }) => environmentId === threadRef.environmentId,
    )?.label ?? gt`This machine`;
  if (!sandboxed) return children;
  if (shown)
    return (
      <View className="flex-1 bg-sheet">
        <View className="flex-1">{children}</View>
        <HostCopyNotice machine={machine} view={view} onHide={() => setShown(false)} />
      </View>
    );
  const hostCopy = { label: gt`Open ${{ machine }}’s copy`, open: () => setShown(true) };
  // While it is being made, the sandbox has nothing to show.
  if (status?.binding) {
    const screen = { threadRef, status, binding: status.binding, hostCopy };
    return view === "changes" ? (
      <SandboxChanges {...screen} />
    ) : view === "files" ? (
      <SandboxFiles {...screen} />
    ) : (
      <SandboxFile {...screen} path={path} line={line} />
    );
  }
  const back = () => navigation.goBack();
  return (
    <View className="flex-1 bg-sheet">
      <AppBar title={m(title)} onBack={back} onBackToList={back} hideBottomBorder />
      <ScreenContent>
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            variant="plain"
            title={gt`This thread’s files are in its sandbox.`}
            detail={gt`${{ machine }}’s copy doesn’t have its changes.`}
            actionLabel={hostCopy.label}
            onAction={hostCopy.open}
          />
        </View>
      </ScreenContent>
    </View>
  );
}
