import type { CodeIntelSignatureHelpResult } from "@t3tools/contracts";
import { T, Var } from "gt-react";

import { Popover, PopoverPopup } from "~/components/ui/popover";

import type { CodePopupAnchor } from "./CodeNavigationPopup";

/**
 * The call being typed, above its line so it never shares a side with the completion list.
 * Focus stays in the editor; it flips below on the file's first rows.
 */
export function CodeSignaturePopup(props: {
  readonly anchor: CodePopupAnchor;
  readonly help: CodeIntelSignatureHelpResult;
  readonly shown: number;
  readonly side?: "top" | "bottom";
}) {
  const signature = props.help.signatures[props.shown];
  if (signature === undefined) return null;
  const active = signature.activeParameter ?? props.help.activeParameter;
  const parameter = active === undefined ? undefined : signature.parameters[active];
  const count = props.help.signatures.length;
  return (
    <Popover open>
      <PopoverPopup
        data-code-signature=""
        anchor={props.anchor}
        side={props.side ?? "top"}
        align="start"
        padding="none"
        initialFocus={false}
        finalFocus={false}
      >
        <div className="flex max-w-[min(40rem,90vw)] items-baseline gap-2 px-2 py-1 font-mono text-xs">
          {count > 1 ? (
            <span className="shrink-0 text-muted-foreground">
              <T>
                <Var>{props.shown + 1}</Var> of <Var>{count}</Var>
              </T>
            </span>
          ) : null}
          <span className="whitespace-pre-wrap break-words">
            {parameter === undefined ? (
              signature.label
            ) : (
              <>
                {signature.label.slice(0, parameter.start)}
                <strong className="font-semibold underline">
                  {signature.label.slice(parameter.start, parameter.end)}
                </strong>
                {signature.label.slice(parameter.end)}
              </>
            )}
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
