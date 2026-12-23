import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ProjectIconColor, ProjectLucideIconName } from "./project.ts";

export const PIN_TAG_SLUG_MAX_LENGTH = 32;
export const PIN_TAG_LABEL_MAX_LENGTH = 40;
export const PIN_TAG_DESCRIPTION_MAX_LENGTH = 200;
export const MAX_PIN_TAGS = 12;
/** Clients and agents give a thread one class; stored tags stay lenient. */
export const MAX_PIN_TAGS_PER_THREAD = 1;

const PIN_TAG_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const PinTagSlug = Schema.String.check(
  Schema.isMaxLength(PIN_TAG_SLUG_MAX_LENGTH),
  Schema.isPattern(PIN_TAG_SLUG_PATTERN),
);
export type PinTagSlug = typeof PinTagSlug.Type;

/** A pinned thread with no `pin:<slug>` tag belongs to this class. */
export const DEFAULT_PIN_TAG: PinTagSlug = "pin";
/** A thread's pin classes are stored as `pin:<slug>` thread tags. */
export const PIN_TAG_PREFIX = "pin:";

export function pinTagOf(slug: PinTagSlug): string {
  return `${PIN_TAG_PREFIX}${slug}`;
}

export function isPinTag(tag: string): boolean {
  return tag.startsWith(PIN_TAG_PREFIX);
}

function isPinTagSlug(value: string): value is PinTagSlug {
  return value.length <= PIN_TAG_SLUG_MAX_LENGTH && PIN_TAG_SLUG_PATTERN.test(value);
}

/** The one reader of `pin:` tags: `[]` unpinned, `["pin"]` pinned with no class, else its classes in tag order. */
export function pinTagSlugs(thread: {
  readonly pinnedAt?: unknown;
  readonly tags?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<PinTagSlug> {
  if (thread.pinnedAt === null || thread.pinnedAt === undefined) return [];
  const slugs: PinTagSlug[] = [];
  for (const tag of thread.tags ?? []) {
    if (!isPinTag(tag)) continue;
    const slug = tag.slice(PIN_TAG_PREFIX.length);
    if (isPinTagSlug(slug) && !slugs.includes(slug)) slugs.push(slug);
  }
  return slugs.length === 0 ? [DEFAULT_PIN_TAG] : slugs;
}

/**
 * The class a thread counts under on its own node: its first stored class, or `pin` when that
 * node's catalog lacks it (or is not known yet). Null when the thread is not pinned.
 */
export function effectivePinClass(
  thread: Parameters<typeof pinTagSlugs>[0],
  ownCatalog: ReadonlyArray<Pick<PinTagDefinition, "slug">> | null | undefined,
): PinTagSlug | null {
  const slug = pinTagSlugs(thread)[0];
  if (slug === undefined) return null;
  return ownCatalog?.some((definition) => definition.slug === slug) === true
    ? slug
    : DEFAULT_PIN_TAG;
}

/** Replaces a thread's `pin:` tags with the given classes; `pin` itself is never stored. */
export function withPinTags(
  tags: ReadonlyArray<string>,
  slugs: ReadonlyArray<PinTagSlug>,
): ReadonlyArray<string> {
  const classes = [...new Set(slugs)].filter((slug) => slug !== DEFAULT_PIN_TAG);
  return [...tags.filter((tag) => !isPinTag(tag)), ...classes.map(pinTagOf)];
}

// Bundled with every client, so an id a client lacks never reaches it.
export const PinTagSoundId = Schema.Literals(["chime", "bell", "alarm", "knock"]);
export type PinTagSoundId = typeof PinTagSoundId.Type;

// Animation, sound and remind fall back on values this build cannot read, so a newer
// client's choice never drops the whole class.
export const PinTagAnimation = Schema.Literals(["none", "pop", "ring"]).pipe(
  Schema.catchDecoding(() => Effect.succeedSome("none" as const)),
  Schema.withDecodingDefault(Effect.succeed("none" as const)),
);
export type PinTagAnimation = typeof PinTagAnimation.Type;

export const PinTagSound = Schema.Literals(["default", "none", ...PinTagSoundId.literals]).pipe(
  Schema.catchDecoding(() => Effect.succeedSome("default" as const)),
  Schema.withDecodingDefault(Effect.succeed("default" as const)),
);
export type PinTagSound = typeof PinTagSound.Type;

export const PinTagRemind = Schema.Literals(["off", "2m", "5m", "10m"]).pipe(
  Schema.catchDecoding(() => Effect.succeedSome("off" as const)),
  Schema.withDecodingDefault(Effect.succeed("off" as const)),
);
export type PinTagRemind = typeof PinTagRemind.Type;

/** Which members a chip counts: waiting on the user, working, or all of them. */
export const PinTagCountMode = Schema.Literals(["attention", "working", "total"]);
export type PinTagCountMode = typeof PinTagCountMode.Type;

export const PinTagAlert = Schema.Literals(["quiet", "normal", "urgent"]);
export type PinTagAlert = typeof PinTagAlert.Type;

export const PinTagDefinition = Schema.Struct({
  slug: PinTagSlug,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(PIN_TAG_LABEL_MAX_LENGTH)),
  /** Written for agents: they pick a class for a thread by this text. */
  description: Schema.String.check(Schema.isMaxLength(PIN_TAG_DESCRIPTION_MAX_LENGTH)),
  icon: ProjectLucideIconName,
  color: ProjectIconColor,
  animation: PinTagAnimation,
  countMode: PinTagCountMode,
  /** A new waiting member opens this chip even when the user picked others. */
  autoAdd: Schema.Boolean,
  alert: PinTagAlert,
  sound: PinTagSound,
  remind: PinTagRemind,
});
export type PinTagDefinition = typeof PinTagDefinition.Type;

export const PLAIN_PIN_TAG_DEFINITION: PinTagDefinition = {
  slug: DEFAULT_PIN_TAG,
  label: "Pin",
  description: "Kept at hand with no other class.",
  icon: "pin",
  color: "gray",
  animation: "none",
  countMode: "total",
  autoAdd: false,
  alert: "normal",
  sound: "default",
  remind: "off",
};

/** List order is chip order and priority. */
export const DEFAULT_PIN_TAGS: ReadonlyArray<PinTagDefinition> = [
  {
    slug: "incident",
    label: "Incident",
    description:
      "Something is broken or on fire and needs the user now: an outage, a failing deploy, a blocked release.",
    icon: "siren",
    color: "red",
    animation: "ring",
    countMode: "attention",
    autoAdd: true,
    alert: "urgent",
    sound: "default",
    remind: "5m",
  },
  {
    slug: "focus",
    label: "Focus",
    description: "The work the user is driving right now and wants to watch while it runs.",
    icon: "target",
    color: "purple",
    animation: "none",
    countMode: "working",
    autoAdd: false,
    alert: "normal",
    sound: "default",
    remind: "off",
  },
  {
    slug: "follow-up",
    label: "Follow-up",
    description: "Not urgent, but the user means to come back to it: a reply owed, a check later.",
    icon: "calendar-clock",
    color: "teal",
    animation: "none",
    countMode: "total",
    autoAdd: false,
    alert: "normal",
    sound: "default",
    remind: "off",
  },
  PLAIN_PIN_TAG_DEFINITION,
];

/** First of each slug wins, `pin` is always present, at most MAX_PIN_TAGS. */
export function normalizePinTags(
  definitions: ReadonlyArray<PinTagDefinition>,
): ReadonlyArray<PinTagDefinition> {
  const seen = new Set<string>();
  const unique = definitions.filter((definition) => {
    if (seen.has(definition.slug)) return false;
    seen.add(definition.slug);
    return true;
  });
  if (!seen.has(DEFAULT_PIN_TAG)) unique.push(PLAIN_PIN_TAG_DEFINITION);
  while (unique.length > MAX_PIN_TAGS) {
    const lastOther = unique.findLastIndex((definition) => definition.slug !== DEFAULT_PIN_TAG);
    unique.splice(lastOther, 1);
  }
  return unique;
}

/** A whole list from a client. `pin` is added when missing, so a full list must already hold it. */
export const PinTagsPatch = Schema.Array(PinTagDefinition).check(
  Schema.isMaxLength(MAX_PIN_TAGS),
  Schema.makeFilter((definitions) =>
    definitions.length < MAX_PIN_TAGS ||
    definitions.some((definition) => definition.slug === DEFAULT_PIN_TAG)
      ? true
      : `A full list of ${MAX_PIN_TAGS} pin classes must include "${DEFAULT_PIN_TAG}".`,
  ),
);

const decodePinTagDefinition = Schema.decodeUnknownOption(PinTagDefinition);
const isIconName = Schema.is(ProjectLucideIconName);
const isIconColor = Schema.is(ProjectIconColor);
const isCountMode = Schema.is(PinTagCountMode);
const isAlert = Schema.is(PinTagAlert);

/**
 * A stored class with a field this build cannot read (a hand edit, a newer build) keeps its slug:
 * the field falls back, so the next settings write does not erase the class.
 */
function repairStoredPinTag(entry: unknown): unknown {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
  const fields = entry as Record<string, unknown>;
  const slug = typeof fields.slug === "string" ? fields.slug : "";
  const label = typeof fields.label === "string" && fields.label !== "" ? fields.label : slug;
  return {
    ...fields,
    label: label.slice(0, PIN_TAG_LABEL_MAX_LENGTH),
    description:
      typeof fields.description === "string"
        ? fields.description.slice(0, PIN_TAG_DESCRIPTION_MAX_LENGTH)
        : "",
    icon: isIconName(fields.icon) ? fields.icon : PLAIN_PIN_TAG_DEFINITION.icon,
    color: isIconColor(fields.color) ? fields.color : PLAIN_PIN_TAG_DEFINITION.color,
    countMode: isCountMode(fields.countMode)
      ? fields.countMode
      : PLAIN_PIN_TAG_DEFINITION.countMode,
    alert: isAlert(fields.alert) ? fields.alert : PLAIN_PIN_TAG_DEFINITION.alert,
    autoAdd: typeof fields.autoAdd === "boolean" ? fields.autoAdd : false,
  };
}

/** Settings read back from disk: only an entry with no valid slug drops, so a hand edit never resets the list. */
export const StoredPinTags = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.Array(PinTagDefinition),
    SchemaTransformation.transform<ReadonlyArray<typeof PinTagDefinition.Encoded>, unknown>({
      decode: (value) =>
        Array.isArray(value)
          ? normalizePinTags(
              value.flatMap((entry) =>
                Option.toArray(decodePinTagDefinition(repairStoredPinTag(entry))),
              ),
            )
          : DEFAULT_PIN_TAGS,
      encode: (values) => values,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_PIN_TAGS)),
);
