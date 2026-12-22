import type { PinTagCatalogDifference } from "@t3tools/client-runtime/pin-tag-editor";
import { useGT } from "gt-react-native";

import { Button } from "../../../components/ui/Button";
import { Notice } from "../../../components/ui/Notice";
import type { PinClassScope } from "../usePinClassScope";

function differenceLines(difference: PinTagCatalogDifference, gt: ReturnType<typeof useGT>) {
  const { label } = difference;
  return [
    difference.onlyThere.length > 0
      ? gt`Only on ${{ label }}: ${{ slugs: difference.onlyThere.join(", ") }}.`
      : null,
    difference.missingThere.length > 0
      ? gt`Missing on ${{ label }}: ${{ slugs: difference.missingThere.join(", ") }}.`
      : null,
    difference.changed.length > 0
      ? gt`Set differently on ${{ label }}: ${{ slugs: difference.changed.join(", ") }}.`
      : null,
    difference.reordered ? gt`${{ label }} has them in another order.` : null,
  ].filter((line) => line !== null);
}

/** What keeps the selected machines from sharing one list, or from being edited here. */
export function PinClassScopeNotices({ scope }: { readonly scope: PinClassScope }) {
  const gt = useGT();
  const { differing, offline, readOnly, unsupported, managed } = scope;
  return (
    <>
      {scope.projectSelected ? (
        <Notice
          icon="info.circle"
          message={gt`Pin classes belong to a machine. Choose all projects in the filter to edit them.`}
        />
      ) : null}
      {offline.length > 0 ? (
        <Notice
          icon="wifi.slash"
          message={gt`${{ machines: offline.join(", ") }} can’t be reached, so its pin classes can’t be edited now.`}
        />
      ) : null}
      {unsupported.length > 0 ? (
        <Notice
          icon="info.circle"
          message={gt`${{ machines: unsupported.join(", ") }} can’t store pin classes yet. Update it to use them there; its pinned threads stay plain pins.`}
        />
      ) : null}
      {readOnly.length > 0 ? (
        <Notice
          icon="info.circle"
          message={gt`This connection can’t change settings on ${{ machines: readOnly.join(", ") }}.`}
        />
      ) : null}
      {managed === undefined ? null : <Notice icon="info.circle" message={managed} />}
      {differing.length > 0 ? (
        <>
          <Notice
            icon="exclamationmark.triangle"
            message={[
              gt`${{ machines: differing.map(({ label }) => label).join(", ") }} has different pin classes.`,
              ...differing.flatMap((difference) => differenceLines(difference, gt)),
              ...(scope.canEdit ? [gt`An edit here replaces those lists with this one.`] : []),
            ].join(" ")}
          />
          {scope.canEdit ? (
            <Button
              fullWidth
              label={gt`Use these everywhere`}
              onPress={() => scope.edit((classes) => [...classes])}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}
