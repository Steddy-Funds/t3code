import {
  DEFAULT_PIN_TAG,
  DEFAULT_PIN_TAGS,
  MAX_PIN_TAGS,
  PIN_TAG_LABEL_MAX_LENGTH,
  PIN_TAG_SLUG_MAX_LENGTH,
  type PinTagDefinition,
  PinTagSlug,
  pinTagSlugs,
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

/** A copy right after the original, numbered until its slug and label are free; null when the list is full. */
export function duplicatePinTag(
  catalog: ReadonlyArray<PinTagDefinition>,
  slug: string,
): { readonly catalog: ReadonlyArray<PinTagDefinition>; readonly slug: string } | null {
  const index = catalog.findIndex((definition) => definition.slug === slug);
  const source = catalog[index];
  if (source === undefined || !canAddPinTag(catalog)) return null;
  for (let number = 2; ; number++) {
    const suffix = String(number);
    const copy = {
      ...source,
      slug: `${slug.slice(0, PIN_TAG_SLUG_MAX_LENGTH - suffix.length - 1).replace(/-+$/, "")}-${suffix}`,
      label: `${source.label.slice(0, PIN_TAG_LABEL_MAX_LENGTH - suffix.length - 1).trimEnd()} ${suffix}`,
    };
    if (catalog.some(({ slug, label }) => slug === copy.slug || label === copy.label)) continue;
    return {
      catalog: [...catalog.slice(0, index + 1), copy, ...catalog.slice(index + 1)],
      slug: copy.slug,
    };
  }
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

export interface PinTagCatalogDifference {
  readonly label: string;
  /** Slugs that environment has and the shown list lacks. */
  readonly onlyThere: ReadonlyArray<string>;
  /** Slugs the shown list has and that environment lacks. */
  readonly missingThere: ReadonlyArray<string>;
  /** Slugs both have, set differently. */
  readonly changed: ReadonlyArray<string>;
  /** Same classes, another priority order. */
  readonly reordered: boolean;
}

function catalogDifference(
  label: string,
  shown: ReadonlyArray<PinTagDefinition>,
  other: ReadonlyArray<PinTagDefinition>,
): PinTagCatalogDifference {
  const shownBySlug = new Map(shown.map((definition) => [definition.slug, definition]));
  const otherBySlug = new Map(other.map((definition) => [definition.slug, definition]));
  const shared = shown.filter((definition) => otherBySlug.has(definition.slug));
  const sharedOrder = shared.map((definition) => definition.slug);
  const otherOrder = other
    .map((definition) => definition.slug)
    .filter((slug) => shownBySlug.has(slug));
  return {
    label,
    onlyThere: other.filter((d) => !shownBySlug.has(d.slug)).map((d) => d.slug),
    missingThere: shown.filter((d) => !otherBySlug.has(d.slug)).map((d) => d.slug),
    changed: shared
      .filter((definition) => !Equal.equals(definition, otherBySlug.get(definition.slug)))
      .map((definition) => definition.slug),
    reordered: !Equal.equals(sharedOrder, otherOrder),
  };
}

/**
 * How the selected environments' lists relate to the one the page shows: which ones differ from
 * it and how, and which cannot store pin tags at all (a write there is dropped).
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
            .map((environment) =>
              catalogDifference(environment.label, representative.catalog, environment.catalog),
            ),
    unsupported: environments
      .filter((environment) => !environment.supportsPinTags)
      .map((environment) => environment.label),
  };
}

/** Pinned threads carrying each stored class, in the environments a save writes to. */
export function countPinTagMembers(
  threads: ReadonlyArray<{
    readonly environmentId: string;
    readonly pinnedAt: string | null;
    readonly source: { readonly tags?: ReadonlyArray<string> | undefined };
  }>,
  environmentIds: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    if (thread.pinnedAt === null || !environmentIds.has(thread.environmentId)) continue;
    for (const slug of pinTagSlugs({ pinnedAt: thread.pinnedAt, tags: thread.source.tags })) {
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    }
  }
  return counts;
}

/** The classes a new list drops from any of these lists that threads still carry, with how many carry each. */
export function removedPinTagsInUse(
  catalogs: ReadonlyArray<ReadonlyArray<PinTagDefinition>>,
  next: ReadonlyArray<Pick<PinTagDefinition, "slug">>,
  counts: ReadonlyMap<string, number>,
): ReadonlyArray<{ readonly label: string; readonly count: number }> {
  const seen = new Set(next.map((definition) => definition.slug));
  return catalogs.flat().flatMap((definition) => {
    const count = counts.get(definition.slug) ?? 0;
    if (seen.has(definition.slug) || count === 0) return [];
    seen.add(definition.slug);
    return [{ label: definition.label, count }];
  });
}
