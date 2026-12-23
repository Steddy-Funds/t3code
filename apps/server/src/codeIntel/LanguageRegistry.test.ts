import { describe, expect, it } from "@effect/vitest";

import { LANGUAGE_ROWS, languageForPath } from "./LanguageRegistry.ts";

describe("LanguageRegistry", () => {
  describe("languageForPath", () => {
    it.each([
      ["a/b.tsp", "tsp", "tsp"],
      ["page.html.tspx", "tsp", "tspx"],
      ["A.TSP", "tsp", "tsp"],
      ["app.py", "python", "python"],
      ["src/index.ts", "typescript", "typescript"],
      ["src/view.tsx", "typescript", "typescriptreact"],
    ])("serves %s with the %s row, as %s", (path, row, documentLanguageId) => {
      expect(languageForPath(path)).toMatchObject({ row: { id: row }, documentLanguageId });
    });

    it.each(["notes.txt", "tsp", "Makefile", "a.tspx.bak", ""])("serves %j with no row", (path) => {
      expect(languageForPath(path)).toBeUndefined();
    });
  });

  describe("the rows", () => {
    it("lists python, typescript and tsp, each by its own id", () => {
      expect(LANGUAGE_ROWS.map((row) => row.id)).toEqual(["python", "typescript", "tsp"]);
    });

    it("gives tsp a Go heap limit under its memory ceiling, as typescript has", () => {
      const rows = LANGUAGE_ROWS.filter((row) => row.id !== "python");
      expect(rows.map((row) => row.id)).toEqual(["typescript", "tsp"]);
      for (const row of rows) {
        expect(row.environment.GOMEMLIMIT).toMatch(/^\d+$/);
        expect(Number(row.environment.GOMEMLIMIT)).toBeLessThan(row.memoryMaxBytes);
      }
    });

    it("has tsp keep the diagnostics the server pushes, and the others ask for none", () => {
      expect(Object.fromEntries(LANGUAGE_ROWS.map((row) => [row.id, row.diagnostics]))).toEqual({
        python: "off",
        typescript: "off",
        tsp: "push",
      });
    });
  });
});
