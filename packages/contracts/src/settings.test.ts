import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClientSettingsPatch,
  ClientServerSettingsPatch,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForProjectMutation,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
  StorageCleanupReport,
  DEFAULT_HANDOFFS_MENU_LIMIT,
  MAX_HANDOFFS_MENU_LIMIT,
  MIN_HANDOFFS_MENU_LIMIT,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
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
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

it("drops theme defaults from a client's settings patch", () => {
  expect(
    decodeClientServerSettingsPatch({
      newWorktreesStartFromOrigin: false,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-11-13T00:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2026-11-13T00:00:00.000Z",
    }),
  ).toEqual({ newWorktreesStartFromOrigin: false });
});

const encodeCleanupReport = Schema.encodeSync(StorageCleanupReport);
const decodeCleanupReport = Schema.decodeUnknownSync(StorageCleanupReport);
const previousReport = Schema.Struct({
  trigger: Schema.Literals(["automatic", "manual"]),
  startedAt: Schema.String,
  finishedAt: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["worktree", "browser-artifacts", "logs"]),
      outcome: Schema.Literals(["removed", "kept", "failed"]),
      reason: Schema.String,
      path: Schema.NullOr(Schema.String),
      threadId: Schema.NullOr(Schema.String),
      threadTitle: Schema.NullOr(Schema.String),
      bytes: Schema.NullOr(Schema.Number),
      files: Schema.NullOr(Schema.Number),
    }),
  ),
  counts: Schema.Struct({ removed: Schema.Number, kept: Schema.Number, failed: Schema.Number }),
  omittedCount: Schema.Number,
  bytesFreed: Schema.Number,
});
const decodePreviousCleanupReport = Schema.decodeUnknownSync(previousReport);

describe("storage cleanup report wire format", () => {
  it("keeps dependency outcomes decodable by clients predating dependency reports", () => {
    // This is the report decoder shipped before dependency reporting. Unknown
    // additive fields can be ignored, but a new kind would reject the whole report.
    const report = {
      trigger: "manual" as const,
      startedAt: "2026-06-10T12:00:00.000Z",
      finishedAt: "2026-06-10T12:00:01.000Z",
      entries: [
        {
          kind: "worktree" as const,
          worktreeResource: "dependencies" as const,
          outcome: "removed" as const,
          reason: "Dependency install removed",
          path: "/managed-worktrees/example/node_modules",
          projectPath: null,
          threadId: null,
          threadTitle: null,
          bytes: 1024,
          files: null,
        },
      ],
      counts: { removed: 1, kept: 0, failed: 0 },
      omittedCount: 0,
      bytesFreed: 1024,
    };
    const wire = encodeCleanupReport(report);
    expect(decodePreviousCleanupReport(wire).entries).toEqual([
      expect.objectContaining({
        kind: "worktree",
        outcome: "removed",
        reason: "Dependency install removed",
        path: report.entries[0]!.path,
      }),
    ]);
    expect(decodeCleanupReport(wire).entries[0]?.worktreeResource).toBe("dependencies");
  });
});

describe("ServerSettings PR watch deadline", () => {
  it("defaults to 45 minutes and validates saved and patched deadlines", () => {
    expect(decodeServerSettings({}).lastcodePullRequestWatchQuietMinutes).toBe(45);
    const input = { lastcodePullRequestWatchQuietMinutes: 90 };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
    for (const minutes of [0, -1, 1.5, 1441, "45", null]) {
      expect(() =>
        decodeServerSettings({ lastcodePullRequestWatchQuietMinutes: minutes }),
      ).toThrow();
      expect(() =>
        decodeServerSettingsPatch({ lastcodePullRequestWatchQuietMinutes: minutes }),
      ).toThrow();
    }
  });
});

describe("ServerSettings local CI limits", () => {
  it("uses responsive defaults and fills omitted persisted limits", () => {
    expect(decodeServerSettings({}).lastcodeLocalCi).toEqual({
      quickCiMode: "auto",
      maxConcurrentRuns: 1,
      packageConcurrency: 1,
      compilerThreads: 2,
      backgroundPriority: true,
    });
    expect(
      decodeServerSettings({ lastcodeLocalCi: { packageConcurrency: 3 } }).lastcodeLocalCi,
    ).toEqual({ ...DEFAULT_SERVER_SETTINGS.lastcodeLocalCi, packageConcurrency: 3 });
  });

  it("preserves partial patches and round-trips the maximum limits", () => {
    expect(decodeServerSettingsPatch({ lastcodeLocalCi: { compilerThreads: 4 } })).toEqual({
      lastcodeLocalCi: { compilerThreads: 4 },
    });
    const input = {
      lastcodeLocalCi: {
        maxConcurrentRuns: 4,
        packageConcurrency: 8,
        compilerThreads: 16,
        backgroundPriority: false,
      },
    };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });

  it.each(["auto", "local", "github"])(
    "round-trips Quick CI mode %s without filling partial writes",
    (quickCiMode) => {
      const input = { lastcodeLocalCi: { quickCiMode } };
      expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
      expect(decodeServerSettingsPatch(input)).toEqual(input);
    },
  );

  it.each([
    ["maxConcurrentRuns", 0],
    ["maxConcurrentRuns", 5],
    ["packageConcurrency", 0],
    ["packageConcurrency", 9],
    ["compilerThreads", 0],
    ["compilerThreads", 17],
    ["compilerThreads", 1.5],
    ["backgroundPriority", "true"],
    ["quickCiMode", "unsupported"],
  ])("rejects invalid %s: %s", (key, value) => {
    const input = { lastcodeLocalCi: { [key]: value } };
    expect(() => decodeServerSettings(input)).toThrow();
    expect(() => decodeServerSettingsPatch(input)).toThrow();
  });
});

describe("storage cleanup settings", () => {
  it("defaults to a full hourly sweep and accepts a partial schedule update", () => {
    expect(decodeServerSettings({}).storageCleanupSchedule).toEqual({
      intervalMinutes: 60,
      alternateGroups: false,
      deferDuringTimeMachine: false,
    });
    expect(
      decodeServerSettingsPatch({
        storageCleanupSchedule: { intervalMinutes: 15, alternateGroups: true },
      }),
    ).toEqual({ storageCleanupSchedule: { intervalMinutes: 15, alternateGroups: true } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanupSchedule: { intervalMinutes: 0 } }),
    ).toThrow();
    expect(() =>
      decodeServerSettingsPatch({ storageCleanupSchedule: { intervalMinutes: 1.5 } }),
    ).toThrow();
  });

  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeDependenciesAfterDays: null,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("accepts dependency retention and keeps it off in saved older custom rules", () => {
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeDependenciesAfterDays: 14 } }),
    ).toEqual({ storageCleanup: { worktreeDependenciesAfterDays: 14 } });
    expect(
      decodeServerSettings({
        worktreeCleanup: {
          mode: "custom",
          rules: {
            worktreeAfterDays: null,
            worktreeOnMerge: false,
            worktreeOnDelete: false,
            worktreeUnchanged: false,
          },
        },
      }).worktreeCleanup,
    ).toMatchObject({ mode: "custom", rules: { worktreeDependenciesAfterDays: null } });
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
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

describe("ClientSettings terminal close confirmation", () => {
  it("keeps confirmation enabled for settings without a saved preference", () => {
    expect(decodeClientSettings({}).confirmTerminalClose).toBe(true);
  });
});

describe("ClientSettings current work details", () => {
  it("defaults hover details off without adding omitted patches", () => {
    expect(decodeClientSettings({}).hoverCurrentWorkDetails).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("hoverCurrentWorkDetails");
  });

  it.each([true, false])("round-trips hover details set to %s", (hoverCurrentWorkDetails) => {
    const preference = { hoverCurrentWorkDetails };
    expect(encodeClientSettings(decodeClientSettings(preference))).toMatchObject(preference);
    expect(decodeClientSettingsPatch(preference)).toEqual(preference);
  });

  it.each(["true", 1, null])("rejects invalid hover details: %j", (hoverCurrentWorkDetails) => {
    expect(() => decodeClientSettings({ hoverCurrentWorkDetails })).toThrow();
    expect(() => decodeClientSettingsPatch({ hoverCurrentWorkDetails })).toThrow();
  });
});

describe("ClientSettings LastCode status icons", () => {
  it("defaults to no overrides and leaves omitted patches unchanged", () => {
    expect(decodeClientSettings({}).lastcodeStatusIcons).toEqual({});
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("lastcodeStatusIcons");
  });

  it("persists and patches arbitrary status keys with every supported shape and style", () => {
    const lastcodeStatusIcons = {
      working: { shape: "triangle", style: "open" },
      stopped: { shape: "square", style: "solid" },
      "future-status": { shape: "diamond", style: "open" },
      custom: { shape: "circle", style: "solid" },
      tinted: { shape: "triangle-right", style: "outline-fill" },
    };
    const preference = { lastcodeStatusIcons };
    expect(encodeClientSettings(decodeClientSettings(preference))).toMatchObject(preference);
    expect(decodeClientSettingsPatch(preference)).toEqual(preference);
    expect(decodeClientSettingsPatch({ lastcodeStatusIcons: {} })).toEqual({
      lastcodeStatusIcons: {},
    });
  });

  it.each([
    null,
    "triangle",
    { working: { shape: "star", style: "open" } },
    { working: { shape: "triangle", style: "filled" } },
    { working: { shape: "circle" } },
    { working: { style: "solid" } },
    { working: null },
  ])("rejects invalid overrides: %j", (lastcodeStatusIcons) => {
    expect(() => decodeClientSettings({ lastcodeStatusIcons })).toThrow();
    expect(() => decodeClientSettingsPatch({ lastcodeStatusIcons })).toThrow();
  });
});

describe("worktree suspension settings", () => {
  it("starts Off without changing existing cleanup settings", () => {
    expect(decodeServerSettings({}).worktreeSuspension).toEqual({ mode: "off" });
    expect(decodeServerSettings({}).projectSettingsOverrides).toEqual({});
    expect(decodeServerSettingsPatch({ worktreeSuspension: { mode: "off" } })).toEqual({
      worktreeSuspension: { mode: "off" },
    });
  });

  it.each([1, 3, 14, 3650])(
    "requires a configured delay and leaves scopes disabled at %s days",
    (afterDays) => {
      const policy = {
        mode: "custom",
        afterDays,
        scopes: { subagents: false, untouchedChildren: false, otherThreads: false },
      };
      expect(
        decodeServerSettings({ worktreeSuspension: { mode: "custom", afterDays } })
          .worktreeSuspension,
      ).toEqual(policy);
      expect(
        decodeServerSettingsPatch({ worktreeSuspension: { mode: "custom", afterDays } }),
      ).toEqual({ worktreeSuspension: policy });
    },
  );

  it("round-trips explicit scopes in environment and project settings", () => {
    const policy = {
      mode: "custom",
      afterDays: 14,
      scopes: { subagents: true, untouchedChildren: false, otherThreads: true },
    };
    const input = {
      worktreeSuspension: policy,
      projectSettingsOverrides: { project: { worktreeSuspension: policy } },
    };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });

  it.each([0, -1, 1.5, 3651, null, "3", undefined])(
    "rejects an invalid suspension delay: %s",
    (afterDays) => {
      const input = { worktreeSuspension: { mode: "custom", afterDays } };
      expect(() => decodeServerSettings(input)).toThrow();
      expect(() => decodeServerSettingsPatch(input)).toThrow();
      expect(() =>
        decodeServerSettings({ projectSettingsOverrides: { project: input } }),
      ).toThrow();
    },
  );

  it("rejects unsupported policies and non-boolean scopes", () => {
    for (const worktreeSuspension of [
      { mode: "inherit" },
      { mode: "custom", afterDays: 3, scopes: { subagents: "true" } },
      null,
    ]) {
      expect(() => decodeServerSettings({ worktreeSuspension })).toThrow();
      expect(() => decodeServerSettingsPatch({ worktreeSuspension })).toThrow();
    }
  });
});

describe("handoffs menu setting", () => {
  it("defaults to seven and accepts the inclusive bounds", () => {
    expect(decodeClientSettings({}).handoffsMenuLimit).toBe(DEFAULT_HANDOFFS_MENU_LIMIT);
    expect(
      decodeClientSettings({ handoffsMenuLimit: MIN_HANDOFFS_MENU_LIMIT }).handoffsMenuLimit,
    ).toBe(1);
    expect(
      decodeClientSettings({ handoffsMenuLimit: MAX_HANDOFFS_MENU_LIMIT }).handoffsMenuLimit,
    ).toBe(50);
    expect(decodeClientSettingsPatch({ handoffsMenuLimit: 12 }).handoffsMenuLimit).toBe(12);
  });

  it("rejects non-integers and values outside the bounds", () => {
    for (const value of [0, 51, 1.5, "7"]) {
      expect(() => decodeClientSettings({ handoffsMenuLimit: value })).toThrow();
      expect(() => decodeClientSettingsPatch({ handoffsMenuLimit: value })).toThrow();
    }
  });
});
describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });

  it("ignores an invalid model filter without dropping the other settings", () => {
    const valid = { include: [{ provider: "newer-provider", model: "orbit-1" }] };
    expect(decodeServerSettings({ usageModelFilter: valid }).usageModelFilter).toEqual(valid);
    const settings = decodeServerSettings({
      usageModelFilter: { exclude: [{ model: "" }] },
      usageModelAliases: { "drift-9": "orbit-1" },
    });
    expect(settings.usageModelFilter).toBeUndefined();
    expect(settings.usageModelAliases).toEqual({ "drift-9": "orbit-1" });
  });
});

it("drops a hand-edited non-string hidden tag and keeps the rest of the settings", () => {
  const settings = decodeServerSettings({
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
  });
  expect(settings.hiddenThreadTags).toEqual(["private"]);
  expect(settings.hideTaggedThreads).toBe(true);
});

describe("ServerSettings secret providers", () => {
  const onePassword = (account: string) => ({
    kind: "one_password",
    label: "Personal",
    config: { account },
  });

  it("keeps an unknown kind or a longer label from invalidating the rest of the settings", () => {
    const openbao = { kind: "openbao", label: "V".repeat(65), config: { address: "https://x" } };
    const decoded = decodeServerSettings({
      worktreesDirectory: "/work",
      secretProviders: { vault: openbao, personal: onePassword("my.1password.com") },
    });
    expect(decoded.worktreesDirectory).toBe("/work");
    expect(encodeServerSettings(decoded).secretProviders).toEqual({
      vault: openbao,
      personal: onePassword("my.1password.com"),
    });
  });

  it("accepts slug ids and null removals but no id that is not a slug", () => {
    expect(
      decodeServerSettingsPatch({
        secretProviders: { "1password": onePassword("my.1password.com"), work: null },
      }).secretProviders,
    ).toEqual({ "1password": onePassword("my.1password.com"), work: null });
    for (const id of ["", "My Vault", "a/b", "-vault"]) {
      expect(() =>
        decodeServerSettingsPatch({ secretProviders: { [id]: onePassword("my.1password.com") } }),
      ).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        secretProviders: { work: { ...onePassword("my.1password.com"), label: "V".repeat(65) } },
      }),
    ).toThrow();
  });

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

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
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
    expect(decodeClientSettings({}).finishedThreadAlerts).toBe("mine");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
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

  it("keeps the retired Grok ACP driver disabled even when explicitly enabled", () => {
    expect(
      resolveProviderInstanceEnabled({
        driver: ProviderDriverKind.make("grok"),
        enabled: true,
        config: { enabled: true },
      }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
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

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.
const decodeOlderDeviceHostSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    deviceHosts: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
  }),
);

it("keeps Expo hosts out of the SSH host list servers and clients before Expo hosts decode", () => {
  const settings = decodeDeviceHostSettings({
    deviceHosts: [{ id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "Expo Simulators" }],
  });
  const wire = encodeServerSettings(settings);
  expect(decodeOlderDeviceHostSettings(wire).deviceHosts).toEqual([
    { id: "mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts.map((host) => host.id)).toEqual(["eas"]);
});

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
  it("requires destructive grants only for explicit saved-data disposal", () => {
    const input = {
      type: "project.delete" as const,
      commandId: "delete" as CommandId,
      projectId: "project" as ProjectId,
    };
    expect(requiredScopesForProjectMutation(input)).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({ ...input, savedWorkspace: { mode: "retain" } }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        ...input,
        savedWorkspace: { mode: "discard", previewToken: "exact-preview" },
      }),
    ).toEqual([
      "environment:maintain",
      "filesystem:read",
      "filesystem:write",
      "source-control:write",
      "orchestration:operate",
    ]);
  });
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

describe("voice settings", () => {
  it("does not import voice consent from ordinary device preferences", () => {
    const imported = {
      voiceTranscriptionEnvironmentId: "env-1",
      voiceTranscriptionDestination: { kind: "environment", environmentId: "env-1" },
      speechPostProcessingEnabled: true,
    };
    expect(decodeClientSettings({}).speechSilenceFiltering).toBe(true);
    expect(decodeClientSettings({}).speechStreaming).toBe(true);
    expect(decodeClientSettings({ speechStreaming: false }).speechStreaming).toBe(false);
    expect(decodeClientSettingsPatch({ speechStreaming: false })).toEqual({
      speechStreaming: false,
    });
    expect(decodeClientSettingsPatch({ speechSilenceFiltering: false })).toEqual({
      speechSilenceFiltering: false,
    });
    for (const key of Object.keys(imported)) {
      expect(decodeClientSettings(imported)).not.toHaveProperty(key);
      expect(decodeClientSettingsPatch(imported)).not.toHaveProperty(key);
    }
  });

  it("keeps the correction cue personal and project vocabulary on the environment", () => {
    expect(decodeClientSettings({}).speechCorrectionWord).toBe("");
    expect(() => decodeClientSettingsPatch({ speechCorrectionWord: "x".repeat(51) })).toThrow();
    expect(DEFAULT_SERVER_SETTINGS.speechProjectCustomWords).toEqual([]);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("speechProjectCustomWords");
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

describe("ClientSettings environment icons", () => {
  it("defaults to semantic colors with the local icon hidden", () => {
    const settings = decodeClientSettings({});
    expect(settings.environmentIconColors).toEqual({});
    expect(settings.showLocalEnvironmentIcon).toBe(false);
  });

  it("accepts per-environment hex colors and the local icon opt-in", () => {
    const input = {
      environmentIconColors: { primary: "#2563eb", remote: "#7C3AED" },
      showLocalEnvironmentIcon: true,
    };
    expect(decodeClientSettings(input)).toMatchObject(input);
    expect(decodeClientSettingsPatch(input)).toEqual(input);
  });

  it.each(["blue", "#123", "#12345678", "#gg0000"])(
    "rejects an invalid environment icon color: %s",
    (color) => {
      expect(() => decodeClientSettings({ environmentIconColors: { primary: color } })).toThrow();
      expect(() =>
        decodeClientSettingsPatch({ environmentIconColors: { primary: color } }),
      ).toThrow();
    },
  );
});

describe("ClientSettings thread provider badges", () => {
  it("enables opaque provider badges at 80% for existing client settings", () => {
    const settings = decodeClientSettings({ showLocalEnvironmentIcon: false });
    expect(settings.showThreadProviderBadge).toBe(true);
    expect(settings.threadProviderBadgeSize).toBe(80);
    expect(settings.threadProviderBadgeTransparency).toBe(0);
  });

  it("keeps omitted badge preferences out of partial updates", () => {
    const patch = decodeClientSettingsPatch({ showLocalEnvironmentIcon: true });
    expect(patch).not.toHaveProperty("showThreadProviderBadge");
    expect(patch).not.toHaveProperty("threadProviderBadgeSize");
    expect(patch).not.toHaveProperty("threadProviderBadgeTransparency");
  });

  it("persists badge appearance while badges are disabled", () => {
    const input = {
      showThreadProviderBadge: false,
      threadProviderBadgeSize: 65,
      threadProviderBadgeTransparency: 30,
    };
    expect(decodeClientSettings(input)).toMatchObject(input);
    expect(decodeClientSettingsPatch(input)).toEqual(input);
  });

  it.each([
    ["threadProviderBadgeSize", 10, 100],
    ["threadProviderBadgeTransparency", 0, 100],
  ] as const)("validates percentage bounds for %s", (key, minimum, maximum) => {
    for (const value of [minimum, maximum]) {
      expect(decodeClientSettings({ [key]: value })[key]).toBe(value);
      expect(decodeClientSettingsPatch({ [key]: value })).toEqual({ [key]: value });
    }
    for (const value of [minimum - 1, maximum + 1, minimum + 0.5, "50", null]) {
      expect(() => decodeClientSettings({ [key]: value })).toThrow();
      expect(() => decodeClientSettingsPatch({ [key]: value })).toThrow();
    }
  });

  it.each(["yes", 1, null])("rejects a non-boolean badge toggle: %s", (value) => {
    expect(() => decodeClientSettings({ showThreadProviderBadge: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ showThreadProviderBadge: value })).toThrow();
  });
});

describe("ClientSettings project icons", () => {
  it("defaults to unrounded icons and preserves an explicit opt-in", () => {
    expect(decodeClientSettings({}).roundedProjectIcons).toBe(false);
    expect(decodeClientSettings({ roundedProjectIcons: true }).roundedProjectIcons).toBe(true);
    expect(decodeClientSettingsPatch({ roundedProjectIcons: true }).roundedProjectIcons).toBe(true);
  });
});

describe("ClientSettings LastCode sidebar preferences", () => {
  it("defaults to the current sidebar", () => {
    const settings = decodeClientSettings({});
    expect(settings.compactLegacySidebarStatuses).toBe(false);
    expect(settings.showThreadWorktreeIndicators).toBe(true);
    expect(settings.legacySidebarScale).toBe(100);
    expect(settings.legacySidebarThreadGroupingStyle).toBe("minimal");
    expect(settings.lastcodeSidebarEnabled).toBe(false);
  });

  it("preserves an explicit thread grouping choice", () => {
    expect(
      decodeClientSettings({ legacySidebarThreadGroupingStyle: "typed-groups" })
        .legacySidebarThreadGroupingStyle,
    ).toBe("typed-groups");
    expect(
      decodeClientSettings({ legacySidebarThreadGroupingStyle: "minimal" })
        .legacySidebarThreadGroupingStyle,
    ).toBe("minimal");
  });

  it("decodes the LastCode choice and drops a saved retired legacy opt-in", () => {
    const input = { lastcodeSidebarEnabled: true, legacySidebarScale: 75 };
    expect(decodeClientSettings(input)).toMatchObject(input);
    expect(decodeClientSettingsPatch(input)).toEqual(input);
    const retired = decodeClientSettings({ legacySidebarEnabled: true });
    expect(retired.lastcodeSidebarEnabled).toBe(false);
    expect(retired).not.toHaveProperty("legacySidebarEnabled");
  });

  it.each(["yes", 1, null])(
    "rejects an invalid LastCode sidebar choice: %s",
    (lastcodeSidebarEnabled) => {
      expect(() => decodeClientSettings({ lastcodeSidebarEnabled })).toThrow();
      expect(() => decodeClientSettingsPatch({ lastcodeSidebarEnabled })).toThrow();
    },
  );

  it("defaults family status subheaders on and preserves an explicit opt-out", () => {
    expect(decodeClientSettings({}).lastcodeSidebarFamilyStatusSubheaders).toBe(true);
    expect(
      decodeClientSettings({ lastcodeSidebarFamilyStatusSubheaders: false })
        .lastcodeSidebarFamilyStatusSubheaders,
    ).toBe(false);
    expect(decodeClientSettingsPatch({ lastcodeSidebarFamilyStatusSubheaders: false })).toEqual({
      lastcodeSidebarFamilyStatusSubheaders: false,
    });
    expect(() =>
      decodeClientSettingsPatch({ lastcodeSidebarFamilyStatusSubheaders: "false" }),
    ).toThrow();
  });

  it("preserves compact legacy sidebar status indicators", () => {
    expect(
      decodeClientSettings({ compactLegacySidebarStatuses: true }).compactLegacySidebarStatuses,
    ).toBe(true);
    expect(
      decodeClientSettingsPatch({ compactLegacySidebarStatuses: true })
        .compactLegacySidebarStatuses,
    ).toBe(true);
  });

  it("preserves an explicit worktree indicator preference", () => {
    expect(
      decodeClientSettings({ showThreadWorktreeIndicators: false }).showThreadWorktreeIndicators,
    ).toBe(false);
    expect(
      decodeClientSettingsPatch({ showThreadWorktreeIndicators: false })
        .showThreadWorktreeIndicators,
    ).toBe(false);
  });

  it.each([50, 75, 100])("accepts a legacy sidebar scale within 50..100: %s", (value) => {
    expect(decodeClientSettings({ legacySidebarScale: value }).legacySidebarScale).toBe(value);
    expect(decodeClientSettingsPatch({ legacySidebarScale: value }).legacySidebarScale).toBe(value);
  });

  it.each([49, 101, 74.5])("rejects an invalid legacy sidebar scale: %s", (value) => {
    expect(() => decodeClientSettings({ legacySidebarScale: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ legacySidebarScale: value })).toThrow();
  });
});

describe("ClientSettings annotation expansion", () => {
  it("defaults annotations to expanded and preserves an explicit preference", () => {
    expect(decodeClientSettings({}).expandThreadAnnotations).toBe(true);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("expandThreadAnnotations");
    for (const expandThreadAnnotations of [true, false]) {
      const preference = { expandThreadAnnotations };
      expect(encodeClientSettings(decodeClientSettings(preference))).toMatchObject(preference);
      expect(decodeClientSettingsPatch(preference)).toEqual(preference);
    }
  });
});

describe("ClientSettings incoming message appearance", () => {
  it("uses neutral theme fill when existing settings have no appearance choice", () => {
    expect(decodeClientSettings({ timestampFormat: "12-hour" })).toMatchObject({
      incomingMessageStyle: "neutral",
      incomingMessageFillColor: null,
      timestampFormat: "12-hour",
    });
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("incomingMessageStyle");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("incomingMessageFillColor");
  });

  it.each(["neutral", "outline"])("round-trips the %s style with a saved fill", (style) => {
    const preference = { incomingMessageStyle: style, incomingMessageFillColor: "#a1B2c3" };
    expect(encodeClientSettings(decodeClientSettings(preference))).toMatchObject(preference);
    expect(decodeClientSettingsPatch(preference)).toEqual(preference);
  });

  it("accepts an explicit reset to automatic theme fill", () => {
    expect(decodeClientSettingsPatch({ incomingMessageFillColor: null })).toEqual({
      incomingMessageFillColor: null,
    });
    expect(
      encodeClientSettings(decodeClientSettings({ incomingMessageFillColor: null }))
        .incomingMessageFillColor,
    ).toBeNull();
  });

  it("rejects unsupported styles", () => {
    expect(() => decodeClientSettings({ incomingMessageStyle: "filled" })).toThrow();
    expect(() => decodeClientSettingsPatch({ incomingMessageStyle: "filled" })).toThrow();
  });

  it.each(["", "red", "#abc", "#aabbccdd", "#gggggg", "rgb(0,0,0)"])(
    "rejects invalid fill color %s",
    (incomingMessageFillColor) => {
      expect(() => decodeClientSettings({ incomingMessageFillColor })).toThrow();
      expect(() => decodeClientSettingsPatch({ incomingMessageFillColor })).toThrow();
    },
  );
});

describe("ClientSettings page scroll overlap", () => {
  it("defaults to enabled and leaves omitted patches unchanged", () => {
    expect(decodeClientSettings({}).pageScrollOverlapEnabled).toBe(true);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("pageScrollOverlapEnabled");
  });

  it.each([false, true])("preserves and patches an explicit %s preference", (enabled) => {
    const preference = { pageScrollOverlapEnabled: enabled };
    expect(decodeClientSettings(preference)).toMatchObject(preference);
    expect(encodeClientSettings(decodeClientSettings(preference))).toMatchObject(preference);
    expect(decodeClientSettingsPatch(preference)).toEqual(preference);
  });
});

describe("ClientSettings larger scrollbars", () => {
  it("is opt-in with defaults that clear the pane resize target", () => {
    const settings = decodeClientSettings({});

    expect(settings.largerScrollbarsEnabled).toBe(false);
    expect(settings.scrollbarWidth).toBe(10);
    expect(settings.scrollbarMargin).toBe(4);
  });

  it.each([
    ["scrollbarWidth", 1, 12],
    ["scrollbarMargin", 0, 6],
  ] as const)("accepts the inclusive %s range", (key, minimum, maximum) => {
    expect(decodeClientSettingsPatch({ [key]: minimum })).toEqual({ [key]: minimum });
    expect(decodeClientSettingsPatch({ [key]: maximum })).toEqual({ [key]: maximum });
    expect(() => decodeClientSettingsPatch({ [key]: minimum - 1 })).toThrow();
    expect(() => decodeClientSettingsPatch({ [key]: maximum + 1 })).toThrow();
  });
});

it.each([-1, 1.5, 3651])("rejects invalid dependency retention %s", (days) => {
  expect(() =>
    decodeServerSettingsPatch({ storageCleanup: { worktreeDependenciesAfterDays: days } }),
  ).toThrow();
});
