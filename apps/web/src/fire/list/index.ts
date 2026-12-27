export const OPEN_FIRED_MESSAGES = "t3:fire:open-list";

export function openFiredMessagesList() {
  window.dispatchEvent(new CustomEvent(OPEN_FIRED_MESSAGES));
}
