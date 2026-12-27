import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  useRef,
  useState,
} from "react";

import { machineIndicator } from "~/state/machineResources";

import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { MachineHoverCard } from "./MachineHoverCard";

/**
 * The machine card on hover (mounted only while open); a click, Enter or Space opens the task
 * manager unless `navigateOnClick` is false, as for chips in a draft. `label` makes a child that
 * isn't focusable a tab stop named "<label> machine resources".
 */
export function MachineHoverTarget({
  environmentId,
  side,
  label,
  labelClipped = false,
  navigateOnClick = true,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly label?: string;
  readonly labelClipped?: boolean;
  readonly navigateOnClick?: boolean;
  readonly side?: ComponentProps<typeof PreviewCardPopup>["side"];
  readonly children: ReactElement;
}) {
  const gt = useGT();

  const { show } = useAtomValue(machineIndicator.machineIndicatorAtom(environmentId));
  const [open, setOpen] = useState(false);
  // Set by a navigating click or key until the pointer leaves or focus moves, so the hover delay
  // started before the click can't open the card over the task manager.
  const suppressedRef = useRef(false);
  const navigate = useNavigate();
  if (!show && !labelClipped) return children;
  const openTaskManager = () => {
    suppressedRef.current = true;
    setOpen(false);
    void navigate({ to: "/machines/$environmentId", params: { environmentId } });
  };
  const openOnKey = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (show) openTaskManager();
    else setOpen(true);
  };
  const openOnClick = (event: MouseEvent) => {
    const touch =
      event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === "touch";
    if (!show || (labelClipped && touch)) setOpen(true);
    else openTaskManager();
  };
  return (
    <PreviewCard
      open={open}
      onOpenChange={(next) => {
        if (next && suppressedRef.current) return;
        setOpen(next);
      }}
    >
      <PreviewCardTrigger
        render={children}
        delay={350}
        closeDelay={120}
        {...(navigateOnClick
          ? {
              onClick: openOnClick,
              onKeyDown: openOnKey,
              onPointerLeave: () => {
                suppressedRef.current = false;
              },
              onBlur: () => {
                suppressedRef.current = false;
              },
            }
          : {})}
        {...(label === undefined
          ? {}
          : {
              role: "button",
              tabIndex: 0,
              "aria-label": show ? gt`${{ label }} machine resources` : label,
            })}
      />
      <PreviewCardPopup
        align="start"
        side={side ?? "top"}
        className="max-w-[calc(100vw-2rem)] overflow-hidden"
      >
        {show ? (
          <MachineHoverCard
            environmentId={environmentId}
            onOpenTaskManager={() => setOpen(false)}
          />
        ) : (
          <div className="max-w-80 px-3 py-2 text-xs wrap-anywhere">{label}</div>
        )}
      </PreviewCardPopup>
    </PreviewCard>
  );
}
