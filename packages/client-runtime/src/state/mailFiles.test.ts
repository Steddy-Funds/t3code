import { MailCard } from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { linkedMailFile, linkMailFiles, mailCardNamedFiles, mailFilesToShow } from "./mailFiles.ts";

const picture = (name: string, more: { mobile?: string; group?: string } = {}) => ({
  name,
  mimeType: "image/png",
  ...more,
});

describe("pictures named in the text", () => {
  const files = [picture("chart.png"), picture("my shot (1).png"), picture("rest.png")];
  const shownIn = (body: string) => {
    const { text, named } = linkMailFiles(body, files);
    const shown = [...text.matchAll(/t3-context:\/\/v1\/([\w-]+)\/([\w-]+)/g)].map(
      ([, kind = "", contextId = ""]) => linkedMailFile(files, { kind, contextId })?.name,
    );
    return { text, shown, named: [...named] };
  };

  it.each([
    ["![Chart](chart.png)", "chart.png"],
    ['![Chart](./chart.png "Week 51")', "chart.png"],
    ["[Shot](my%20shot%20(1).png)", "my shot (1).png"],
    ["[Shot](<my shot (1).png>)", "my shot (1).png"],
  ])("finds the file of %s", (body, name) => {
    expect(shownIn(body)).toMatchObject({ shown: [name], named: [name] });
  });

  it.each([
    "`![Chart](chart.png)`",
    "```md\n![Chart](chart.png)\n```",
    "[Site](https://x.dev/chart.png)",
  ])("leaves %s as it is", (body) => {
    expect(shownIn(body)).toEqual({ text: body, shown: [], named: [] });
  });
});

it("lists each picture once, by group, numbered with those in the text that it leaves out", () => {
  const files = [
    picture("cart.png", { mobile: "cart-phone.png", group: "Checkout" }),
    picture("home.png", { group: "Home" }),
    picture("cart-phone.png", { group: "Checkout" }),
    picture("named.png", { group: "Checkout" }),
    picture("pay.png", { group: "Checkout" }),
    { name: "report.html", mimeType: "text/html" },
    { name: "logo.svg", mimeType: "image/svg+xml" },
  ];
  const { groups, pictures, downloads } = mailFilesToShow(files, new Set(["named.png"]));
  expect(
    groups.map(({ title, files: inGroup }) => [
      title,
      ...inGroup.map(({ file, place }) => `${place} ${file.name}`),
    ]),
  ).toEqual([
    ["Checkout", "1 cart.png", "3 pay.png"],
    ["Home", "4 home.png"],
  ]);
  expect(pictures.map(({ name }) => name)).toEqual(["cart.png", "pay.png", "home.png"]);
  expect(downloads.map(({ name }) => name)).toEqual(["report.html", "logo.svg"]);
});

it("hides card-named pictures and card files from the mail gallery unless the picture has a group", () => {
  const decodeCard = Schema.decodeUnknownSync(MailCard);
  const cards = {
    screens: decodeCard({
      title: "Screens",
      preview: { show: "pictures", pictures: ["ungrouped.png", "grouped.png"] },
      full: { preset: "gallery", pictures: ["ungrouped.png", "grouped.png", "third.png"] },
    }),
    spec: decodeCard({
      title: "Spec",
      preview: { show: "drawing", html: "preview.html" },
      full: { preset: "document", file: "spec.md" },
    }),
    diff: decodeCard({
      title: "Diff",
      preview: { show: "bullets", bullets: ["One"] },
      full: { preset: "before_after", pairs: [{ before: "before.png", after: "after.png" }] },
    }),
  };
  const files = [
    picture("ungrouped.png"),
    picture("grouped.png", { group: "Checkout" }),
    picture("third.png"),
    picture("before.png"),
    picture("after.png", { group: "Compare" }),
    picture("icon.png"),
    picture("plain.png"),
    { name: "preview.html", mimeType: "text/html" },
    { name: "spec.md", mimeType: "text/markdown" },
    { name: "keep.pdf", mimeType: "application/pdf" },
  ];
  const inCards = mailCardNamedFiles({
    body: "Review [Screens](card:screens), [Spec](card:spec), and [Diff](card:diff).",
    cards,
    questions: [{ icon: { picture: "icon.png" } }],
  });
  const { pictures, downloads } = mailFilesToShow(files, new Set(), inCards);
  expect(pictures.map(({ name }) => name)).toEqual(["plain.png", "grouped.png", "after.png"]);
  expect(downloads.map(({ name }) => name)).toEqual(["keep.pdf"]);

  // If rewritten text drops a card link and no question names it, its files stay visible.
  const afterRewrite = mailCardNamedFiles({
    body: "Short summary without card links.",
    cards,
    questions: [{ card: "spec", icon: { picture: "icon.png" } }],
  });
  const shownAfterRewrite = mailFilesToShow(files, new Set(), afterRewrite);
  expect(shownAfterRewrite.pictures.map(({ name }) => name)).toEqual([
    "ungrouped.png",
    "third.png",
    "before.png",
    "plain.png",
    "grouped.png",
    "after.png",
  ]);
  expect(shownAfterRewrite.downloads.map(({ name }) => name)).toEqual(["keep.pdf"]);
});
