import { headingSlug } from "@t3tools/client-runtime/state/mailDocuments";

export function findDocumentHeadingByHash(
  container: HTMLElement,
  hash: string,
): HTMLElement | null {
  const target = headingSlug(hash);
  if (!target) return null;
  const compactTarget = target.replace(/-+/g, "-");
  let compactMatch: HTMLElement | null = null;
  for (const heading of container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const slug = headingSlug(heading.textContent ?? "");
    if (slug === target) return heading;
    if (compactMatch === null && slug.replace(/-+/g, "-") === compactTarget) {
      compactMatch = heading;
    }
  }
  return compactMatch;
}
