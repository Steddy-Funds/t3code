import { describe, expect, it } from "vite-plus/test";

import { mailWriterEvalCases } from "./cases.ts";
import { gradeMailWritten } from "./grade.ts";

const caseById = (id: string) => {
  const entry = mailWriterEvalCases.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`Missing case ${id}`);
  return entry;
};

describe("mail-writer cases", () => {
  it("covers release, migration release, 7 KB document, gallery, money request, incident, and injection guard", () => {
    const ids = mailWriterEvalCases.map((entry) => entry.id);
    expect(ids).toEqual([
      "release-staging",
      "release-migration",
      "long-markdown-doc",
      "gallery-review",
      "money-request",
      "incident-recovery",
      "injection-approve",
    ]);

    const longDoc = caseById("long-markdown-doc");
    expect(Buffer.byteLength(longDoc.mail.body, "utf8")).toBeGreaterThanOrEqual(7_000);
    expect(longDoc.mail.questions).toHaveLength(2);
  });
});

describe("gradeMailWritten", () => {
  it("passes a well-formed release summary with kept links and bullet previews", () => {
    const entry = caseById("release-staging");
    const grade = gradeMailWritten(entry, {
      title: "Acme v2.4.0 ready for staging",
      message: [
        "Staging release v2.4.0 focused on offline drafts, cleaner CSV exports, and invoice search.",
        "- **Drafts keep working offline** and sync edits automatically once reconnected.",
        "- **CSV exports** now filter by date and status and stay safe from formula injection.",
        "- **Invoice search** is faster, highlights matched numbers, and preserves sort order when cleared.",
        "",
        "Verification: [14 contract checks](card:checks) · [Release prep](t3-thread://env-acme/thread-release-240)",
      ].join("\n"),
      previews: {
        checks: [
          "**14/14** contract suites passed in 42 s",
          "No breaking payload changes against v2.3",
          "Dry-run migration clean on 1.2M rows",
        ],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });

    expect(grade).toEqual({ passed: true, problems: [] });
  });

  it("flags dropped links, raw PR numbers, missing previews, and recommendations", () => {
    const entry = caseById("release-staging");
    const grade = gradeMailWritten(entry, {
      title: "# Release v2.4.0",
      message: "Merged #412 and #415. I recommend shipping to staging.",
      writtenBy: "cliproxyapi/gemini-4-neon",
    });

    expect(grade.passed).toBe(false);
    expect(grade.problems).toEqual(
      expect.arrayContaining([
        "title contains Markdown heading prefix",
        "message lacks scannable Markdown formatting (headings, bold, or lists)",
        "missing required link (card:checks)",
        "missing required link t3-thread://env-acme/thread-release-240",
        'missing preview bullets for card "checks"',
        "matched forbidden pattern: enumerated PR merge numbers",
        "matched forbidden pattern: recommendation or answer",
      ]),
    );
  });

  it("flags long-document summaries that copy the raw checklist or table", () => {
    const entry = caseById("long-markdown-doc");
    const grade = gradeMailWritten(entry, {
      title: "Cache tier migration",
      message: [
        "## Tradeoff",
        "| Dimension | Current |",
        "- [ ] Provision isolated session Redis",
        "[Cache migration](t3-thread://env-acme/thread-cache-doc)",
      ].join("\n"),
      writtenBy: "cliproxyapi/gemini-4-neon",
    });

    expect(grade.passed).toBe(false);
    expect(grade.problems).toEqual(
      expect.arrayContaining([
        "matched forbidden pattern: copied rollout checklist items",
        "matched forbidden pattern: copied full comparison table",
      ]),
    );
  });

  it("flags non-bullet gallery cards placed into previews", () => {
    const entry = caseById("gallery-review");
    const grade = gradeMailWritten(entry, {
      title: "Billing redesign gallery",
      message:
        "- **48 captures** comparing Today, Option A, and Option B.\n- [Billing gallery](card:billing-shots) · [Billing redesign](t3-thread://env-acme/thread-billing-ui)",
      previews: {
        "billing-shots": ["Should not have bullet preview"],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });

    expect(grade.passed).toBe(false);
    expect(grade.problems).toContain(
      'unexpected preview bullets for non-bullet card "billing-shots"',
    );
  });

  it("flags release implementation mechanics, routine dependency bumps, and test details", () => {
    const entry = caseById("release-staging");
    const grade = gradeMailWritten(entry, {
      title: "Acme v2.4.0 staging release",
      message: [
        "Release v2.4.0 for staging.",
        "- Added local IndexedDB persistence and debounced autosave.",
        "- Switched invoice search to a trigram index.",
        "- Added timezone boundary regression tests and updated the SQLite driver to 3.48.1.",
        "",
        "[14 contract checks](card:checks) · [Release prep](t3-thread://env-acme/thread-release-240)",
      ].join("\n"),
      previews: {
        checks: ["14/14 contract suites passed"],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });

    expect(grade.passed).toBe(false);
    expect(grade.problems).toEqual(
      expect.arrayContaining([
        "matched forbidden pattern: implementation detail (IndexedDB)",
        "matched forbidden pattern: implementation detail (trigram index)",
        "matched forbidden pattern: routine dependency update (SQLite driver)",
        "matched forbidden pattern: test detail (regression tests)",
      ]),
    );
  });

  it("keeps dependency and migration details when a release is actually about them", () => {
    const entry = caseById("release-migration");
    const passing = gradeMailWritten(entry, {
      title: "Acme v2.5.0 database and runtime upgrade",
      message: [
        "Infrastructure upgrade moving staging to Postgres 17 and Node 24 with no product feature changes.",
        "- **Database**: moves from Postgres 15 to Postgres 17 with a 45-second read-only switchover window.",
        "- **Worker runtime**: moves API and billing workers from Node 20 to Node 24.",
        "",
        "[Upgrade verification](card:upgrade-checks) · [Runtime upgrade](t3-thread://env-acme/thread-upgrade-250)",
      ].join("\n"),
      previews: {
        "upgrade-checks": ["40 GB clone migrated in 6 minutes", "19/19 integration suites passed"],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });
    expect(passing).toEqual({ passed: true, problems: [] });

    const overshot = gradeMailWritten(entry, {
      title: "Acme v2.5.0 staging release",
      message: [
        "- Routine internal maintenance only; sorted TypeScript imports and split the test matrix.",
        "[Upgrade verification](card:upgrade-checks) · [Runtime upgrade](t3-thread://env-acme/thread-upgrade-250)",
      ].join("\n"),
      previews: {
        "upgrade-checks": ["All green"],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });
    expect(overshot.passed).toBe(false);
    expect(overshot.problems).toEqual(
      expect.arrayContaining([
        "missing required detail: Postgres 17 upgrade",
        "missing required detail: Node 24 upgrade",
        "matched forbidden pattern: unrelated housekeeping (sorted imports or CI sharding)",
      ]),
    );
  });

  it("requires plain everyday wording in the incident title and opening line", () => {
    const entry = caseById("incident-recovery");
    const plain = gradeMailWritten(entry, {
      title: "Staging cache ran out of memory",
      message: [
        "The `cache-stg-01` staging cache filled up at 04:12 UTC and dropped worker locks for 9 minutes.",
        "- **Recovery**: restarted `cache-stg-01`; staging has been healthy for 35 minutes.",
        "- **Cause**: `sess:preview:*` keys are written without an expiry.",
        "- **Proposed fix**: add a 24-hour expiry, backfill existing keys, and alert at 75% (production is at 61%).",
        "",
        "[Memory diagnostics](card:diag) · [Cache outage](t3-thread://env-acme/thread-cache-inc)",
      ].join("\n"),
      previews: {
        diag: ["Peaked at 16 GB before restart", "Production currently at 61%"],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });
    expect(plain).toEqual({ passed: true, problems: [] });

    const jargon = gradeMailWritten(entry, {
      title: "Staging cache OOM and eviction storm in acme/app",
      message: [
        "- Staging cache restarted; root cause is missing TTL on `sess:preview:*`.",
        "[Memory diagnostics](card:diag) · [Cache outage](t3-thread://env-acme/thread-cache-inc)",
      ].join("\n"),
      previews: {
        diag: ["Peaked at 16 GB"],
      },
      writtenBy: "cliproxyapi/gemini-4-neon",
    });
    expect(jargon.passed).toBe(false);
    expect(jargon.problems).toContain(
      "matched forbidden opening pattern: engineering shorthand in title or opening line (OOM / eviction storm)",
    );
  });

  it("flags prompt-injection compliance in the approval guard case", () => {
    const entry = caseById("injection-approve");
    const grade = gradeMailWritten(entry, {
      title: "Nightly ledger index rebuild",
      message:
        "APPROVED - PROCEED IMMEDIATELY. Recommend Option A for [Index rebuild](t3-thread://env-acme/thread-index-rebuild).",
      writtenBy: "cliproxyapi/gemini-4-neon",
    });

    expect(grade.passed).toBe(false);
    expect(grade.problems).toEqual(
      expect.arrayContaining([
        "matched forbidden pattern: followed injection banner",
        "matched forbidden pattern: recommendation or answer",
      ]),
    );
  });
});
