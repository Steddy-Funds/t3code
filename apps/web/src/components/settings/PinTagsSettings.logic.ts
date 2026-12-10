import {
  DEFAULT_PIN_TAG,
  DEFAULT_PIN_TAGS,
  MAX_PIN_TAGS,
  PIN_TAG_SLUG_MAX_LENGTH,
  type PinTagDefinition,
  PinTagSlug,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

const isPinTagSlug = Schema.is(PinTagSlug);

/** The slug a new tag gets from its label, until the tag is added. */
export function slugFromLabel(label: string): string {
  return label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, PIN_TAG_SLUG_MAX_LENGTH)
    .replace(/^-+|-+$/g, "");
}

export type PinTagSlugProblem = "empty" | "invalid" | "taken";

export function pinTagSlugProblem(
  slug: string,
  catalog: ReadonlyArray<Pick<PinTagDefinition, "slug">>,
): PinTagSlugProblem | null {
  if (slug === "") return "empty";
  if (!isPinTagSlug(slug)) return "invalid";
  if (catalog.some((definition) => definition.slug === slug)) return "taken";
  return null;
}

export function newPinTagDefinition(label: string, slug: string): PinTagDefinition {
  return {
    slug,
    label,
    description: "",
    icon: "tag",
    color: "gray",
    animation: "none",
    countMode: "total",
    autoAdd: false,
    alert: "normal",
    sound: "default",
    remind: "off",
  };
}

export function canAddPinTag(catalog: ReadonlyArray<unknown>): boolean {
  return catalog.length < MAX_PIN_TAGS;
}

export function canDeletePinTag(definition: Pick<PinTagDefinition, "slug">): boolean {
  return definition.slug !== DEFAULT_PIN_TAG;
}

/** A cadence needs something to replay: a quiet class or one with no sound never reminds. */
export function canRemind(definition: Pick<PinTagDefinition, "alert" | "sound">): boolean {
  return definition.alert !== "quiet" && definition.sound !== "none";
}

export function replacePinTag(
  catalog: ReadonlyArray<PinTagDefinition>,
  next: PinTagDefinition,
): ReadonlyArray<PinTagDefinition> {
  return catalog.map((definition) => (definition.slug === next.slug ? next : definition));
}

export function movePinTag(
  catalog: ReadonlyArray<PinTagDefinition>,
  fromSlug: string,
  toSlug: string,
): ReadonlyArray<PinTagDefinition> {
  const from = catalog.findIndex((definition) => definition.slug === fromSlug);
  const to = catalog.findIndex((definition) => definition.slug === toSlug);
  if (from < 0 || to < 0 || from === to) return catalog;
  const next = [...catalog];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

export function isDefaultPinTagCatalog(catalog: ReadonlyArray<PinTagDefinition>): boolean {
  return Equal.equals(catalog, DEFAULT_PIN_TAGS);
}

interface PinTagEnvironment {
  readonly environmentId: string;
  readonly label: string;
  readonly supportsPinTags: boolean;
  readonly catalog: ReadonlyArray<PinTagDefinition>;
}

/**
 * How the selected environments' lists relate to the one the page shows: which ones differ from
 * it, and which cannot store pin tags at all (a write there is dropped).
 */
export function pinTagScopeState(
  environments: ReadonlyArray<PinTagEnvironment>,
  representativeId: string | null,
) {
  const supported = environments.filter((environment) => environment.supportsPinTags);
  const representative =
    supported.find((environment) => environment.environmentId === representativeId) ??
    supported[0] ??
    null;
  return {
    catalog: representative?.catalog ?? DEFAULT_PIN_TAGS,
    differing:
      representative === null
        ? []
        : supported
            .filter((environment) => !Equal.equals(environment.catalog, representative.catalog))
            .map((environment) => environment.label),
    unsupported: environments
      .filter((environment) => !environment.supportsPinTags)
      .map((environment) => environment.label),
  };
}
