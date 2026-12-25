import { MAIL_ICON_MAX_BYTES, type MailIconImageType, type MailSender } from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

type MailIcon = NonNullable<NonNullable<MailSender["project"]>["icon"]>;

const IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const SVG_OPENING =
  /^\s*(?:(?:<\?(?:(?!\?>)[^])*\?>|<!--(?:(?!-->)[^])*-->|<!doctype[^>[]*(?:\[[^\]]*\]\s*)?>)\s*)*<svg[\s/>]/i;

const startsWith = (bytes: Uint8Array, start: ReadonlyArray<number>, offset = 0) =>
  start.every((byte, index) => bytes[offset + index] === byte);
const asciiOf = (text: string) => Array.from(text, (letter) => letter.charCodeAt(0));

export const iconTypeOf = (bytes: Uint8Array): MailIconImageType | null => {
  if (bytes.byteLength === 0 || bytes.byteLength > MAIL_ICON_MAX_BYTES) return null;
  const byHeader = imageMimeTypeFromBytes(bytes);
  const image = IMAGES.find((type) => type === byHeader);
  if (image !== undefined) return image;
  if (startsWith(bytes, [0, 0, 1, 0])) return "image/x-icon";
  if (startsWith(bytes, asciiOf("ftypavi"), 4)) return "image/avif";
  return SVG_OPENING.test(new TextDecoder().decode(bytes)) ? "image/svg+xml" : null;
};

const isWhatItSays = (icon: MailIcon) =>
  icon.kind !== "image" || iconTypeOf(Buffer.from(icon.base64, "base64")) === icon.mimeType;

export const withoutFalseIcon = (from: MailSender): MailSender => {
  if (from.project?.icon === undefined || isWhatItSays(from.project.icon)) return from;
  const { icon: _, ...project } = from.project;
  return { ...from, project };
};
