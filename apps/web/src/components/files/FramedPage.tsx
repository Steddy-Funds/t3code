import { useGT } from "gt-react";
import { AppWindowIcon } from "lucide-react";
import { useLayoutEffect, type ReactNode } from "react";

import type { FramedPageControl } from "~/hooks/useFramedPage";
import type { HtmlRenderStillFrame } from "~/hooks/useHtmlRenderStill";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { toastManager } from "../ui/toast";

export function FramedPage(props: {
  readonly page: FramedPageControl;
  readonly title: string;
  readonly still: HtmlRenderStillFrame | null;
  readonly children: ReactNode;
  readonly className?: string;
  readonly prepare?: () => Promise<boolean> | undefined;
}) {
  const gt = useGT();
  const { page, still, title } = props;
  const { live, loaded, phase, stillRef, hover, unhover } = page;
  const enter = () => {
    if (page.enter()) return;
    toastManager.add({ type: "info", title: gt`Answer the secret request first` });
  };
  const open = async () => {
    const preparing = live ? undefined : props.prepare?.();
    if (preparing === undefined || (await preparing)) enter();
  };
  const cover = (
    <button
      type="button"
      aria-label={gt`Open ${{ title }}`}
      className={cn(
        "absolute inset-0 cursor-pointer rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        phase === "hovered" && "pointer-events-none",
      )}
      onClick={() => void open()}
      onFocus={(event) => {
        if (event.currentTarget.matches(":focus-visible")) void open();
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "mouse") hover();
      }}
      onWheel={hover}
    />
  );
  return (
    <div className={cn("relative isolate", props.className)} onPointerLeave={unhover}>
      {live && loaded ? null : (
        <div className="absolute inset-0 overflow-y-auto">
          <div className="relative min-h-full" style={{ height: still?.height }}>
            {still ? (
              <iframe
                ref={stillRef}
                src={still.src}
                title={title}
                sandbox=""
                tabIndex={-1}
                className="absolute inset-0 size-full border-0"
                style={{ colorScheme: still.appearance }}
              />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center gap-2 rounded-lg border border-border bg-muted/30 px-4 text-sm text-muted-foreground transition-opacity delay-300 starting:opacity-0">
                <AppWindowIcon aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 truncate" dir={textDirection(title)}>
                  {title}
                </span>
              </div>
            )}
            {live ? null : cover}
          </div>
        </div>
      )}
      {live ? <LivePage page={page}>{props.children}</LivePage> : null}
      {live && phase !== "open" ? cover : null}
    </div>
  );
}

function LivePage({
  page,
  children,
}: {
  readonly page: FramedPageControl;
  readonly children: ReactNode;
}) {
  const { attach, frameRef, loaded } = page;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the mounted live frame to its window's focus guard
  useLayoutEffect(() => {
    const frame = frameRef.current;
    return frame === null ? undefined : attach(frame);
  }, [attach, frameRef]);
  return <div className={cn("absolute inset-0", !loaded && "opacity-0")}>{children}</div>;
}
