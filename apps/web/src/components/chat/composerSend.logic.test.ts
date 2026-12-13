import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerImageAttachment, ComposerThreadDraftState } from "../../composerDraftStore";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import { threadContextReference } from "../../lib/composerContextRecords";
import {
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  approvalRedirectNotice,
  composerDraftContentChanged,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  referencedThreadContexts,
  reviewSendContent,
} from "./composerSend.logic";

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("approvalRedirectNotice", () => {
  const settled = {
    draftChanged: false,
    declined: true,
    approvalResponding: false,
    approvalArrived: false,
  };

  it("says the decline went through when the draft changed after it", () => {
    expect(approvalRedirectNotice({ ...settled, draftChanged: true })).toBe(
      "Approval declined. Your message changed, so it wasn't sent.",
    );
    expect(approvalRedirectNotice({ ...settled, draftChanged: true, declined: false })).toBe(
      "Your message changed, so it wasn't sent.",
    );
  });

  it("explains an approval already being answered", () => {
    expect(
      approvalRedirectNotice({ ...settled, declined: false, approvalResponding: true }),
    ).toMatch(/already being answered/);
  });

  it("explains an approval that arrived during the decline", () => {
    expect(approvalRedirectNotice({ ...settled, approvalArrived: true })).toMatch(
      /Another approval arrived/,
    );
  });

  it("stays quiet when the decline failed or the user left the thread", () => {
    expect(approvalRedirectNotice({ ...settled, declined: false })).toBeNull();
    expect(approvalRedirectNotice(settled)).toBeNull();
  });
});

describe("reviewSendContent", () => {
  const comment: ReviewCommentContext = {
    id: "ctx_1",
    sectionId: "image:0",
    sectionTitle: "Image comment",
    filePath: "mock.png",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "pin 1",
    text: "Make this bigger.",
    diff: "",
  };
  const marked: ComposerImageAttachment = {
    type: "image",
    id: "marked_1",
    name: "mock-pins.png",
    mimeType: "image/png",
    sizeBytes: 3,
    previewUrl: "blob:marked",
    file: new File(["x"], "mock-pins.png", { type: "image/png" }),
  };

  it("carries the pictures its comments point at, and none by default", () => {
    expect(reviewSendContent([comment], [marked]).images).toEqual([marked]);
    expect(reviewSendContent([comment]).images).toEqual([]);
  });

  it("references each marked copy in the prompt besides the comments", () => {
    const second: ComposerImageAttachment = {
      ...marked,
      id: "marked_2",
      name: "other-pins.png",
      previewUrl: "blob:marked2",
    };
    const { prompt } = reviewSendContent([comment], [marked, second]);
    const ids = collectInlineContextIds(prompt);
    for (const id of ["marked_1", "marked_2"]) {
      expect(ids).toContain(toKindScopedComposerContextId("image", id));
    }
    expect(ids.length).toBe(3);
    expect(reviewSendContent([comment]).prompt).not.toContain("marked_");
  });
});
