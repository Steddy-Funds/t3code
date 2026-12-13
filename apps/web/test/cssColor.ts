/** A colour as the browser computes it (`rgb(…)`), so a theme's hex compares with rendered styles. */
export function cssColor(color: string): string {
  const probe = document.createElement("span");
  probe.style.color = color;
  document.body.append(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return computed;
}

export function cssColors(colors: ReadonlyArray<string>): ReadonlyArray<string> {
  return colors.map(cssColor);
}
