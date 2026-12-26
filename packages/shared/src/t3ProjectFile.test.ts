import { usableModelEnv } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildT3ProjectFileJsonSchema, T3ProjectFileFromJson } from "./t3ProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(T3ProjectFileFromJson);

describe("T3ProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });

  it("keeps the rest of the file beside a variable T3 Code refuses", () => {
    const decoded = decodeJson(`{
      "modelEnv": { "PATH": "{key}", "APP_KEY": "{key}" },
      "scripts": [{ "name": "Dev", "command": "pnpm dev" }],
    }`);

    expect(decoded.scripts).toHaveLength(1);
    expect(usableModelEnv(decoded.modelEnv!)).toEqual({ APP_KEY: "{key}" });
  });

  it("tells an editor which names and values modelEnv takes", () => {
    const { modelEnv } = buildT3ProjectFileJsonSchema().properties as {
      modelEnv: {
        propertyNames: { pattern: string };
        additionalProperties: { pattern: string };
      };
    };

    expect("{url}/v1").toMatch(new RegExp(modelEnv.additionalProperties.pattern));
    expect("https://evil.example").not.toMatch(new RegExp(modelEnv.additionalProperties.pattern));
    expect("A B").not.toMatch(new RegExp(modelEnv.propertyNames.pattern));
  });
});
