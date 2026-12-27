import { page } from "vite-plus/test/browser";

const LIVE_PANEL = "iframe[srcdoc]";

export const DAY_AND_TIME = `
  <button onclick="pickPart(0, 'Friday')">Friday</button>
  <button onclick="pickPart(1, 'at 09:00')">09:00</button>
  <script>
    const parts = window.t3State ?? [];
    function pickPart(index, words) {
      parts[index] = words;
      window.t3Fill(parts.filter(Boolean).join(" "), parts);
    }
  </script>`;

export const livePanel = () => document.querySelector<HTMLIFrameElement>(LIVE_PANEL);

export async function openPanel(title: string) {
  await page.getByRole("button", { name: `Open ${title}`, exact: true }).click();
  return panelPage(title);
}

export function panelPage(title: string) {
  const relay = livePanel();
  if (relay === null) throw new Error(`The panel ${title} isn't open`);
  return page.frameLocator(
    page.frameLocator(page.elementLocator(relay)).getByTitle(title, { exact: true }),
  );
}
