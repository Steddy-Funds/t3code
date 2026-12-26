import { vi } from "vite-plus/test";

export async function savedFile(save: () => Promise<void>) {
  const saved = Promise.withResolvers<{ name: string; text: Promise<string> }>();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.resolve({ name: this.download, text: fetch(this.href).then((file) => file.text()) });
  });
  try {
    await save();
    const { name, text } = await saved.promise;
    return { name, text: await text };
  } finally {
    click.mockRestore();
  }
}
