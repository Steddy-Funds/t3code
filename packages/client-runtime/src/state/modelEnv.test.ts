import { ProjectId, type ServerSettings } from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  modelEnvPatch,
  modelEnvRowText,
  projectModelEnv,
  withModelEnvVariable,
  withoutModelEnvVariable,
} from "./modelEnv.ts";

const project = ProjectId.make("project-1");
const settings = (entry?: ServerSettings["projectSettingsOverrides"][ProjectId]) => ({
  projectSettingsOverrides: entry === undefined ? {} : { [project]: entry },
});
const file = { modelEnv: { OPENAI_API_KEY: "{key}" } };

describe("a project's model variables", () => {
  it("keeps the file's variables when one is added in the settings", () => {
    const fromFile = projectModelEnv(settings(), project, file);
    expect(fromFile.source).toBe("t3.json");
    expect(withModelEnvVariable(fromFile, "OPENAI_BASE_URL", "{url}/v1")).toEqual({
      OPENAI_API_KEY: "{key}",
      OPENAI_BASE_URL: "{url}/v1",
    });
  });

  it("switches the file's variables off with the last one, and goes back to them", () => {
    const off = withoutModelEnvVariable(
      projectModelEnv(settings(), project, file),
      "OPENAI_API_KEY",
    );
    expect(off).toEqual({});
    const patch = modelEnvPatch(settings({ defaultAutoPull: true }), project, off);
    expect(patch.projectSettingsOverrides?.[project]).toEqual({
      defaultAutoPull: true,
      modelEnv: {},
    });
    const back = modelEnvPatch(settings({ defaultAutoPull: true, modelEnv: {} }), project, null);
    expect(back.projectSettingsOverrides?.[project]).toEqual({ defaultAutoPull: true });
  });

  it("leaves no empty override in a project whose file has none", () => {
    const own = projectModelEnv(settings({ modelEnv: { APP_KEY: "{key}" } }), project, null);
    expect(withoutModelEnvVariable(own, "APP_KEY")).toBeNull();
  });

  it("says why a variable of the file isn't set", () => {
    expect(modelEnvRowText({ name: "PATH", value: "{key}" }, mSource)).toContain("Choose another");
    expect(modelEnvRowText({ name: "APP_URL", value: "https://example.com" }, mSource)).toContain(
      "doesn’t set this value",
    );
  });
});
