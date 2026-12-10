import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildExpandedImagePreview,
  commentedImageOf,
  resolveMarkdownMediaPreview,
} from "./ExpandedImagePreview";

describe("resolveMarkdownMediaPreview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["t3code:", "https:"],
    ["t3code-dev:", "https:"],
    ["http:", "http:"],
    ["https:", "https:"],
  ])(
    "resolves protocol-relative media on %s without changing its source",
    async (pageProtocol, mediaProtocol) => {
      vi.stubGlobal("window", { location: { protocol: pageProtocol } });
      const source = "//cdn.example.com/recording.mp4?token=a%2FB&v=1#t=2";
      const preview = await resolveMarkdownMediaPreview({
        source,
        createAssetUrl: async () => {
          throw new Error("Remote media must not request a local asset URL.");
        },
      });

      expect(preview?.images[0]).toMatchObject({
        src: `${mediaProtocol}${source}`,
        originalUrl: source,
        actionsSource: {
          src: `${mediaProtocol}${source}`,
          reference: { kind: "url", url: source },
        },
      });
    },
  );
});

describe("commentedImageOf", () => {
  const item = (overrides: Partial<Parameters<typeof commentedImageOf>[0]>) => ({
    src: "blob:x",
    name: "x.png",
    ...overrides,
  });

  it("names the image a pin on this item sits on", () => {
    const explicit = { source: "attachment", attachmentId: "att_1" } as const;
    expect(commentedImageOf(item({ type: "video", commentImage: explicit }))).toBeUndefined();
    expect(
      commentedImageOf(
        item({
          commentImage: explicit,
          actionsSource: {
            kind: "image",
            name: "x.png",
            src: "blob:x",
            reference: { kind: "file", path: "a.png", relativePath: "a.png" },
          },
        }),
      ),
    ).toEqual(explicit);
    expect(
      commentedImageOf(
        item({
          actionsSource: {
            kind: "image",
            name: "x.png",
            src: "blob:x",
            reference: { kind: "file", path: "a.png", relativePath: "a.png" },
          },
        }),
      ),
    ).toEqual({ source: "file", path: "a.png" });
    expect(
      commentedImageOf(
        item({
          actionsSource: {
            kind: "image",
            name: "x.png",
            src: "blob:x",
            reference: { kind: "url", url: "https://example.com/x.png" },
          },
        }),
      ),
    ).toEqual({ source: "url", url: "https://example.com/x.png" });
    expect(commentedImageOf(item({}))).toBeUndefined();
  });
});

describe("buildExpandedImagePreview", () => {
  it("names a sent message's images by attachment id, only when asked", () => {
    const images = ["a", "b"].map((id) => ({
      type: "image" as const,
      id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 3,
      previewUrl: `blob:${id}`,
    }));
    expect(
      buildExpandedImagePreview(images, "b", undefined, { sent: true })?.images.map(
        (item) => item.commentImage,
      ),
    ).toEqual([
      { source: "attachment", attachmentId: "a" },
      { source: "attachment", attachmentId: "b" },
    ]);
    for (const item of buildExpandedImagePreview(images, "b")?.images ?? []) {
      expect(item).not.toHaveProperty("commentImage");
    }
  });

  it("keeps MIME type for stored images without a filename extension", () => {
    const preview = buildExpandedImagePreview(
      [
        {
          type: "image",
          id: "heic-1",
          name: "photo",
          mimeType: "image/heic",
          sizeBytes: 3,
          previewUrl: "blob:heic",
        },
      ],
      "heic-1",
    );
    expect(preview?.images[0]).toMatchObject({
      name: "photo",
      mimeType: "image/heic",
      src: "blob:heic",
    });
  });
});
