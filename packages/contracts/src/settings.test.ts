import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  DEFAULT_MACHINE_THRESHOLDS,
  MACHINE_BUCKETS_MAX,
  MACHINE_HOLD_MAX_MS,
} from "./machineResources.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  idleCompactionPatch,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForProjectMutation,
  requiredScopesForServerSettingsPatch,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);

it("adds fire defaults to saved SnapShot settings and keeps reminders off when disabled", () => {
  const saved = {
    snapShotEnabled: true,
    snapShotIncludeAccessibility: false,
    snapShotFlash: false,
  };
  expect(decodeClientSettings(saved)).toMatchObject({
    ...saved,
    fireFromOtherApps: true,
    fireScreenshot: true,
    fireReminderAt: "18:00",
  });
  const changed = { fireFromOtherApps: false, fireScreenshot: false, fireReminderAt: null };
  expect(decodeClientSettings(encodeClientSettings(decodeClientSettings(changed)))).toMatchObject(
    changed,
  );
  expect(decodeClientSettings({ fireReminderAt: "00:00" }).fireReminderAt).toBe("00:00");
  expect(() => decodeClientSettings({ fireReminderAt: "24:00" })).toThrow();
});

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

it("leaves thread records off until someone turns them on, also with an account saved", () => {
  const threadRecords = { accountId: "0123456789abcdef0123456789abcdef" };
  expect(decodeServerSettings({}).threadRecords.enabled).toBe(false);
  expect(decodeServerSettings({ threadRecords }).threadRecords.enabled).toBe(false);
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });
});

describe("ClientSettings notifications", () => {
  it("requires opt-in when existing settings omit notification preferences", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(false);
  });

  it("notifies on a stressed machine unless the user turned it off", () => {
    expect(decodeClientSettings({}).notifyOnMachineStressed).toBe(true);
    expect(decodeClientSettings({ notifyOnMachineStressed: false }).notifyOnMachineStressed).toBe(
      false,
    );
  });
});

describe("ServerSettings machine resource thresholds", () => {
  const patchThresholds = (thresholds: Record<string, unknown>) =>
    decodeServerSettingsPatch({ machineResources: { thresholds } });

  it.each([
    ["loadPerCore", [0.001, 1_000], [0, -1]],
    ["memoryUsedPercent", [0.001, 100], [0, 100.001]],
    ["windowsCpuPercent", [0.001, 100], [0, 100.001]],
    ["windowsCpuHoldMs", [0, MACHINE_HOLD_MAX_MS], [-1, MACHINE_HOLD_MAX_MS + 1, 1.5]],
    ["enterHoldMs", [0, MACHINE_HOLD_MAX_MS], [-1, MACHINE_HOLD_MAX_MS + 1, 1.5]],
    ["exitHoldMs", [0, MACHINE_HOLD_MAX_MS], [-1, MACHINE_HOLD_MAX_MS + 1, 1.5]],
    ["exitFactor", [0.001, 1], [0, 1.001]],
  ] as const)("bounds %s at both edges", (key, accepted, rejected) => {
    for (const value of accepted) {
      expect(patchThresholds({ [key]: value }).machineResources?.thresholds).toEqual({
        [key]: value,
      });
      expect(
        decodeServerSettings({ machineResources: { thresholds: { [key]: value } } })
          .machineResources.thresholds,
      ).toEqual({ ...DEFAULT_MACHINE_THRESHOLDS, [key]: value });
    }
    for (const value of rejected) {
      expect(() => patchThresholds({ [key]: value })).toThrow();
    }
  });

  it("defaults the thresholds when stored settings predate them", () => {
    expect(decodeServerSettings({}).machineResources.thresholds).toEqual(
      DEFAULT_MACHINE_THRESHOLDS,
    );
    expect(decodeServerSettings({ machineResources: {} }).machineResources.thresholds).toEqual(
      DEFAULT_MACHINE_THRESHOLDS,
    );
    expect(DEFAULT_SERVER_SETTINGS.machineResources.thresholds).toEqual(DEFAULT_MACHINE_THRESHOLDS);
    // The load management lane is off until the user turns it on.
    for (const stored of [
      {},
      { machineResources: {} },
      { machineResources: { loadManagement: {} } },
    ]) {
      expect(decodeServerSettings(stored).machineResources.loadManagement).toEqual({
        enabled: false,
        guardHoldSeconds: 120,
        pauseHoldSeconds: 60,
      });
    }
    expect(DEFAULT_MACHINE_THRESHOLDS).toEqual({
      loadPerCore: 12.5,
      memoryUsedPercent: 92.5,
      windowsCpuPercent: 95,
      windowsCpuHoldMs: 300_000,
      enterHoldMs: 10_000,
      exitHoldMs: 60_000,
      exitFactor: 0.85,
      gpuVramUsedPercent: 92.5,
      gpuUtilPercent: 95,
      gpuUtilHoldMs: 300_000,
    });
  });

  it("patches only the thresholds it names", () => {
    expect(decodeServerSettingsPatch({ machineResources: {} })).toEqual({ machineResources: {} });
    expect(patchThresholds({ enterHoldMs: 0, exitFactor: 0.5 })).toEqual({
      machineResources: { thresholds: { enterHoldMs: 0, exitFactor: 0.5 } },
    });
  });
});

describe("ServerSettings machine buckets", () => {
  const rules = [{ field: "command", op: "contains", value: "cargo" }];
  const stored = {
    id: "builds",
    name: "Builds",
    rules,
    provenance: {
      createdBy: { type: "user" },
      updatedBy: { type: "auto", threadId: "thread-a" },
      updatedAt: "2026-11-07T00:00:00.000Z",
    },
  };

  it("defaults to no buckets for settings stored before them", () => {
    expect(decodeServerSettings({}).machineResources.buckets).toEqual({});
    expect(
      decodeServerSettings({ machineResources: { thresholds: {} } }).machineResources,
    ).toMatchObject({ buckets: {} });
    expect(DEFAULT_SERVER_SETTINGS.machineResources.buckets).toEqual({});
  });

  it("reads a bucket back from the settings file", () => {
    const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(ServerSettings));
    const settings = decodeFile(
      JSON.stringify({ machineResources: { buckets: { builds: stored } } }),
    );
    expect(settings.machineResources.buckets).toMatchObject({
      builds: { id: "builds", name: "Builds", rules },
    });
  });

  it("patches buckets per entry, null deleting one, provenance optional", () => {
    expect(
      decodeServerSettingsPatch({
        machineResources: {
          buckets: { builds: { id: "builds", name: "Builds", rules }, old: null },
        },
      }),
    ).toEqual({
      machineResources: { buckets: { builds: { id: "builds", name: "Builds", rules }, old: null } },
    });
  });

  it("caps a patch at the bucket limit", () => {
    const entries = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`b${index}`, null]));
    expect(() =>
      decodeServerSettingsPatch({ machineResources: { buckets: entries(MACHINE_BUCKETS_MAX) } }),
    ).not.toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        machineResources: { buckets: entries(MACHINE_BUCKETS_MAX + 1) },
      }),
    ).toThrow();
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("ClientSettings side-by-side diff", () => {
  it("is off unless settings or a patch say otherwise", () => {
    expect(decodeClientSettings({}).diffSideBySide).toBe(false);
    expect(decodeClientSettings({ diffSideBySide: true }).diffSideBySide).toBe(true);
  });

  it.each([
    { value: "stacked", valid: true },
    { value: "split", valid: true },
    { value: "sideBySide", valid: false },
    { value: "side-by-side", valid: false },
  ])("decodes diffLayout $value: $valid", ({ value, valid }) => {
    if (valid) {
      expect(decodeClientSettings({ diffLayout: value }).diffLayout).toBe(value);
    } else {
      expect(() => decodeClientSettings({ diffLayout: value })).toThrow();
    }
  });

  it("writes only diffLayout values an older build decodes", () => {
    const written = encodeClientSettings(decodeClientSettings({ diffSideBySide: true }));
    expect(["stacked", "split"]).toContain(written.diffLayout);
    expect(written.diffSideBySide).toBe(true);
    expect(encodeClientSettings(decodeClientSettings({})).diffLayout).toBe("stacked");
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveReportedProviderEnabled", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const projectId = ProjectId.make("project-a");
  const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: grok },
  };
  // Older servers omit `availability`.
  const live = {
    instanceId,
    driver: "grok",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  };

  it("keeps a legacy Grok an older server still runs selectable", () => {
    expect(resolveReportedProviderEnabled(settings, null, live)).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, { ...live, auth: { status: "unknown" } }),
    ).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        auth: { status: "unauthenticated" },
      }),
    ).toBe(false);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        installed: false,
        availability: "unavailable",
      }),
    ).toBe(false);
  });

  it("still honors every off switch for a live legacy Grok", () => {
    const off = (instance: ServerSettings["providerInstances"][ProviderInstanceId]) =>
      resolveReportedProviderEnabled(
        { ...settings, providerInstances: { [instanceId]: instance } },
        null,
        live,
      );
    expect(off({ ...grok, enabled: false })).toBe(false);
    expect(off({ driver: grok.driver, config: { enabled: false } })).toBe(false);
    expect(
      resolveReportedProviderEnabled(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
        projectId,
        live,
      ),
    ).toBe(false);
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("mailbox settings", () => {
  it("ask for more than settings:write to choose who holds the user's answers or which file is read", () => {
    expect(requiredScopesForServerSettingsPatch({ mailbox: { environmentId: null } })).toEqual([
      "settings:write",
      "orchestration:operate",
    ]);
    expect(
      requiredScopesForServerSettingsPatch({ mailbox: { spendGuidelinesPath: "/rules.md" } }),
    ).toEqual(["settings:write", "filesystem:read"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);
