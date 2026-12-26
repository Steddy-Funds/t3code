import { MailId, MailFileHash, EnvironmentId } from "@t3tools/contracts";
import { resolveComposerPanelResource } from "@t3tools/client-runtime/state/composer-panel";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ComposerPanel } from "./ComposerPanel";

it("looks up a panel by filename only in the offering mail message", () => {
  const panel = { title: "Schedule", height: 120, seq: 2, page: { file: "panel.html" } };
  const id = MailId.make("4128e02b-15ca-4de6-ae18-575811032e1f");
  const sha256 = MailFileHash.make("b".repeat(64));
  const message = (seq: number, hash: MailFileHash) => ({
    by: "agent" as const,
    seq,
    files: [
      {
        name: "panel.html",
        state: "here" as const,
        page: { title: "Schedule", height: 120 },
        mimeType: "text/html",
        sha256: hash,
        bytes: 300,
      },
    ],
  });
  const first = message(1, MailFileHash.make("a".repeat(64)));
  const second = message(2, sha256);
  expect(resolveComposerPanelResource(panel, { id, messages: [first, second] })).toEqual({
    _tag: "mail-file",
    mailId: id,
    sha256,
  });
  expect(resolveComposerPanelResource(panel, { id, messages: [first] })).toBeNull();
});

it("only shows one quiet line when the panel is missing", async () => {
  await using screen = await render(
    <ComposerPanel
      environmentId={EnvironmentId.make("test")}
      panel={{ title: "Schedule", height: 120, seq: 1, page: { file: "missing.html" } }}
      onFill={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Unable to load Schedule")).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
});
