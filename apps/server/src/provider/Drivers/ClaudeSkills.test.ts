import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { discoverClaudeSkills as discoverSkills } from "./ClaudeSkills.ts";

// Windows makes the managed directory fixture-controlled without reading host policy or skills.
const discoverClaudeSkills = (
  ...[config, cwd, environment = {}]: Parameters<typeof discoverSkills>
) =>
  discoverSkills(config, cwd, environment).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
  );

const discoverSkillNames = (...args: Parameters<typeof discoverClaudeSkills>) =>
  Effect.map(discoverClaudeSkills(...args), (skills) => skills.map((skill) => skill.name));

const discoverSkillLocations = (...args: Parameters<typeof discoverClaudeSkills>) =>
  Effect.map(discoverClaudeSkills(...args), (skills) =>
    skills.map((skill) => [skill.name, skill.scope, skill.path]),
  );

const skillEnablement = (
  skills: ReadonlyArray<{ readonly name: string; readonly enabled: boolean }>,
) => skills.map((skill) => [skill.name, skill.enabled]);

const makeTempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
  return { fs, path, tempDir };
});

const makeClaudeHome = Effect.map(makeTempDir, (fixture) => ({
  ...fixture,
  configDir: fixture.path.join(fixture.tempDir, "claude-home"),
}));

// Registry paths use the native cwd spelling, and macOS temp folders sit behind a
// /var -> /private/var symlink, so tests that compare registry paths resolve it first.
const makeRealClaudeHome = Effect.gen(function* () {
  const { fs, path, tempDir: tempAlias } = yield* makeTempDir;
  const tempDir = yield* fs.realPath(tempAlias);
  return { fs, path, tempDir, configDir: path.join(tempDir, "claude-home") };
});

const writeSkill = Effect.fn(function* (
  skillsDir: string,
  directoryName: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillDir = path.join(skillsDir, directoryName);
  yield* fs.makeDirectory(skillDir, { recursive: true });
  yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), contents);
});

const skillWithBody = (frontmatterField: string) =>
  ["---", frontmatterField, "---", "", "# Body"].join("\n");

const namedSkill = (name: string) => skillWithBody(`name: ${name}`);

const writeDeploySkill = (skillsDir: string, description: string) =>
  writeSkill(
    skillsDir,
    "deploy",
    ["---", "name: deploy", `description: ${description}`, "---"].join("\n"),
  );

const writePluginManifest = Effect.fn(function* (
  pluginDir: string,
  manifest: Record<string, unknown>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestDir = path.join(pluginDir, ".claude-plugin");
  yield* fs.makeDirectory(manifestDir, { recursive: true });
  yield* fs.writeFileString(path.join(manifestDir, "plugin.json"), JSON.stringify(manifest));
});

const writeInstalledPlugins = Effect.fn(function* (
  pluginsDir: string,
  plugins: Record<string, unknown>,
  registryFields: Record<string, unknown> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(pluginsDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(pluginsDir, "installed_plugins.json"),
    JSON.stringify({ ...registryFields, plugins }),
  );
});

const settingsWriter = (fileName: string) =>
  Effect.fn(function* (claudeDir: string, settings: string | Record<string, unknown>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(claudeDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(claudeDir, fileName),
      typeof settings === "string" ? settings : JSON.stringify(settings),
    );
  });

const writeSettings = settingsWriter("settings.json");
const writeLocalSettings = settingsWriter("settings.local.json");

const writeOauthAccount = Effect.fn(function* (
  configDir: string,
  organizationUuid: string,
  accountUuid: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(
    path.join(configDir, ".claude.json"),
    JSON.stringify({ oauthAccount: { organizationUuid, accountUuid } }),
  );
});

// `programDir` stands in for the Windows Program Files or ProgramData folder.
const writeManagedSettings = Effect.fn(function* (programDir: string, settingsJson: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const managedDir = path.join(programDir, "ClaudeCode");
  yield* fs.makeDirectory(managedDir, { recursive: true });
  yield* fs.writeFileString(path.join(managedDir, "managed-settings.json"), settingsJson);
});

// `backlinkEnding` follows the worktree path in the repository's `gitdir` back-pointer file.
const addGitWorktree = Effect.fn(function* (
  repository: string,
  worktree: string,
  name: string,
  backlinkEnding = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worktreeGitDirectory = path.join(repository, ".git", "worktrees", name);
  yield* fs.makeDirectory(worktree);
  yield* fs.makeDirectory(worktreeGitDirectory, { recursive: true });
  yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDirectory}\n`);
  yield* fs.writeFileString(path.join(worktreeGitDirectory, "commondir"), "../..\n");
  yield* fs.writeFileString(
    path.join(worktreeGitDirectory, "gitdir"),
    `${path.join(worktree, ".git")}${backlinkEnding}`,
  );
});

const syncedPlugins = [
  {
    pluginId: "plugin_01pstack",
    name: "pstack",
    directory: "pstack",
    skill: "poteto-mode",
  },
  {
    pluginId: "plugin_01design",
    name: "0f6a7c9e-1111-4222-8333-444444444444",
    generation: 2,
    directory: "0f6a7c9e-1111-4222-8333-444444444444~g2",
    prefix: "design",
    skill: "design-critique",
  },
];

const writeSyncedPluginBucket = Effect.fn(function* (
  synced: string,
  bucketName: string,
  skillSuffix = "",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bucket = path.join(synced, bucketName);
  for (const plugin of syncedPlugins) {
    const pluginDir = path.join(bucket, plugin.directory);
    yield* writeSkill(path.join(pluginDir, "skills"), plugin.skill + skillSuffix, "# Synced");
    yield* writePluginManifest(pluginDir, { name: plugin.prefix ?? plugin.name });
  }
  yield* fs.writeFileString(
    path.join(bucket, "manifest.json"),
    JSON.stringify({
      lastUpdated: 1761990000000,
      plugins: syncedPlugins.map(({ pluginId, name, generation }) => ({
        pluginId,
        name,
        ...(generation ? { generation } : {}),
      })),
    }),
  );
  yield* fs.writeFileString(path.join(synced, `.bucket-${bucketName}`), "");
  return bucket;
});

// One `review` skill per install scope, registered for two plugins whose install
// records span project, local, user and managed scopes.
const makePluginScopes = Effect.gen(function* () {
  const { fs, path, tempDir, configDir } = yield* makeRealClaudeHome;
  const workspace = path.join(tempDir, "workspace");
  const install = (scope: string) => path.join(configDir, "plugins", scope);
  const review = (scope: string) => path.join(install(scope), "skills", "review", "SKILL.md");
  yield* fs.makeDirectory(path.join(workspace, ".git"), { recursive: true });
  yield* fs.makeDirectory(path.join(workspace, "packages", "app"), { recursive: true });
  const aliased = path.join(tempDir, "aliased");
  yield* fs.symlink(workspace, aliased);
  for (const scope of ["user", "project", "local", "managed"]) {
    yield* writeSkill(path.join(install(scope), "skills"), "review", "# Review");
  }
  yield* writeInstalledPlugins(path.join(configDir, "plugins"), {
    "plugin@shop": [
      { scope: "project", projectPath: aliased, installPath: install("local") },
      { scope: "project", projectPath: workspace, installPath: install("project") },
      { scope: "user", installPath: install("user") },
      { scope: "managed", installPath: install("managed") },
    ],
    "local@shop": [
      { scope: "local", projectPath: workspace, installPath: install("local") },
      { scope: "project", projectPath: workspace, installPath: install("project") },
      { scope: "managed", installPath: install("missing") },
      { scope: "managed", installPath: install("managed") },
      { scope: "user", installPath: install("user") },
    ],
  });
  yield* writeSettings(configDir, '{"enabledPlugins":{"plugin@shop":true,"local@shop":false}}');
  yield* writeSettings(
    path.join(workspace, ".claude"),
    '{"enabledPlugins":{"plugin@shop":false,"local@shop":true,"other@shop":["^1.0.0"]}}',
  );
  const projectLocations = [
    ["local:review", "project", review("local")],
    ["plugin:review", "project", review("project")],
  ];
  const settings = { homePath: configDir };
  return { fs, path, tempDir, settings, workspace, aliased, review, projectLocations };
});

// Plugin folders for CLAUDE_CODE_PLUGIN_DIRS and --plugin-dir: a manifest-named plugin,
// an unnamed one, one the settings mute, and a bundle holding one manifest plugin.
const makeInlinePluginDirs = Effect.gen(function* () {
  const { path, tempDir: workspace } = yield* makeTempDir;
  const dir = (name: string) => path.join(workspace, name);
  yield* writePluginManifest(dir("named"), { name: "acme" });
  yield* writeSkill(
    path.join(dir("named"), "skills"),
    "qa",
    "---\ndescription: QA a ticket\n---\n",
  );
  yield* writeSkill(path.join(dir("unnamed"), "skills"), "lint", "# Lint");
  yield* writeSkill(path.join(dir("muted"), "skills"), "hidden", "# Hidden");
  yield* writePluginManifest(path.join(dir("bundle"), "tools"), { name: "tools" });
  yield* writeSkill(path.join(dir("bundle"), "tools", "skills"), "fmt", "# Fmt");
  yield* writeSkill(path.join(dir("bundle"), "loose", "skills"), "ignored", "# Ignored");
  yield* writeSkill(path.join(dir("inherited"), "skills"), "stale", "# Stale");
  return { path, workspace, configDir: dir("config"), dir };
});

const inlinePluginSkills = [
  { name: "acme:qa", scope: "user", description: "QA a ticket" },
  { name: "tools:fmt", scope: "user", description: undefined },
  { name: "unnamed:lint", scope: "user", description: undefined },
];

// The same `deploy` skill in the user folder and in the workspace's .agents and .claude folders.
const makeDeployCollision = Effect.gen(function* () {
  const { path, tempDir, configDir } = yield* makeClaudeHome;
  const workspace = path.join(tempDir, "workspace");
  yield* writeDeploySkill(path.join(configDir, "skills"), "User deploy.");
  yield* writeDeploySkill(path.join(workspace, ".agents", "skills"), "Agents deploy.");
  yield* writeDeploySkill(path.join(workspace, ".claude", "skills"), "Claude deploy.");
  const userDeploy = {
    name: "deploy",
    path: path.join(configDir, "skills", "deploy", "SKILL.md"),
    enabled: true,
    scope: "user",
    description: "User deploy.",
  };
  return { path, tempDir, configDir, workspace, userDeploy };
});

const discoverUserSkills = Effect.fn(function* (
  frontmatterNameByDirectory: Record<string, string>,
  settingsJson: string,
) {
  const { path, configDir } = yield* makeClaudeHome;
  for (const [directoryName, name] of Object.entries(frontmatterNameByDirectory)) {
    yield* writeSkill(path.join(configDir, "skills"), directoryName, namedSkill(name));
  }
  yield* writeSettings(configDir, settingsJson);
  return yield* discoverClaudeSkills({ homePath: configDir });
});

it.layer(NodeServices.layer)("discoverClaudeSkills", (it) => {
  it.effect("discovers the signed-in account's synced org skills under anthropic-skills", () =>
    Effect.gen(function* () {
      const { fs, path, configDir } = yield* makeClaudeHome;
      const org = "11111111-1111-4111-8111-111111111111";
      const account = "22222222-2222-4222-8222-222222222222";
      const synced = path.join(configDir, "skills", "synced");
      yield* writeSkill(
        path.join(synced, `${org}_${account}`),
        "pdf",
        "---\ndescription: PDFs.\n---\n",
      );
      yield* writeSkill(
        path.join(synced, `33333333-3333-4333-8333-333333333333_${account}`),
        "other-org",
        "# Other org",
      );
      yield* writeOauthAccount(configDir, org.toUpperCase(), account);

      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), []);
      yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${account}`), "");
      yield* writeSkill(path.join(synced, `${org}_${account}`), "pdf.v2", "# Unsupported name");
      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(skills, [
        {
          name: "anthropic-skills:pdf",
          path: path.join(synced, `${org}_${account}`, "pdf", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "PDFs.",
        },
      ]);
      yield* writeSettings(configDir, '{"syncClaudeAiSkills":false}');
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), []);
      yield* writeSettings(configDir, "{}");
      const tokenAccount = "55555555-5555-4555-8555-555555555555";
      yield* writeSkill(path.join(synced, `${org}_${tokenAccount}`), "token-skill", "# Token");
      yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${tokenAccount}`), "");
      assert.deepEqual(
        yield* discoverSkillNames({ homePath: configDir }, undefined, {
          CLAUDE_CODE_OAUTH_TOKEN: "token",
          CLAUDE_CODE_ACCOUNT_UUID: tokenAccount,
        }),
        ["anthropic-skills:token-skill"],
      );
    }),
  );

  it.effect("discovers enabled plugin skills with manifest names and ignores skill overrides", () =>
    Effect.gen(function* () {
      const { path, configDir } = yield* makeClaudeHome;
      const plugin = path.join(configDir, "plugins", "cache", "shop", "plugin", "1.0.0");
      const disabled = path.join(configDir, "plugins", "disabled");
      yield* writeSkill(path.join(disabled, "skills"), "hidden", "# Hidden");
      yield* writeSkill(path.join(plugin, "skills"), "plain", "# Plain");
      yield* writeSkill(
        path.join(plugin, "engineering"),
        "review",
        "---\nname: review-alias\ndescription: Review changes.\ndisable-model-invocation: true\nuser-invocable: false\n---\n",
      );
      yield* writePluginManifest(plugin, {
        name: "manifest-plugin",
        skills: ["./engineering/review"],
      });
      yield* writeInstalledPlugins(path.join(configDir, "plugins"), {
        "plugin@shop": [{ scope: "user", installPath: plugin }],
        "disabled@shop": [{ scope: "user", installPath: disabled }],
        "unconfigured@shop": [{ scope: "user", installPath: disabled }],
      });
      yield* writeSettings(
        configDir,
        '{"enabledPlugins":{"plugin@shop":true,"disabled@shop":false,"uninstalled@shop":true,"other@shop":["^1.0.0"]},"skillOverrides":{"manifest-plugin:plain":"off"}}',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(skills, [
        {
          name: "manifest-plugin:plain",
          path: path.join(plugin, "skills", "plain", "SKILL.md"),
          enabled: true,
          scope: "user",
        },
        {
          name: "manifest-plugin:review-alias",
          path: path.join(plugin, "engineering", "review", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "Review changes.",
          userInvocationOnly: true,
          userInvocable: false,
        },
      ]);
    }),
  );

  it.effect("reads a directory-marketplace plugin from its folder, not the install cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const marketplace = path.join(tempDir, "marketplace");
      const source = path.join(marketplace, "plugins", "p");
      const cache = path.join(configDir, "plugins", "cache", "local", "p", "0.0.1");
      yield* writeSkill(path.join(cache, "skills"), "old-name", "---\nname: old-name\n---\n");
      yield* writeSkill(path.join(source, "skills"), "new-name", "---\nname: new-name\n---\n");
      yield* fs.makeDirectory(path.join(marketplace, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(marketplace, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ name: "local", plugins: [{ name: "p", source: "./plugins/p" }] }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "known_marketplaces.json"),
        JSON.stringify({
          local: {
            source: { source: "directory", path: marketplace },
            installLocation: marketplace,
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "p@local": [{ scope: "user", installPath: cache }] } }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"p@local":true}}',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["p:new-name"],
      );
    }),
  );

  it.effect("merges project and local plugin enablement in native registry order", () =>
    Effect.gen(function* () {
      const { path, settings, workspace, aliased, review, projectLocations } =
        yield* makePluginScopes;
      const nestedWorkspace = path.join(workspace, "packages", "app");
      const localLocation = [["local:review", "project", review("local")]];
      assert.deepEqual(yield* discoverSkillLocations(settings, workspace), localLocation);
      assert.deepEqual(yield* discoverSkillLocations(settings, nestedWorkspace), [
        ["plugin:review", "project", review("project")],
      ]);
      const projectClaude = path.join(workspace, ".claude");
      yield* writeLocalSettings(
        projectClaude,
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":false},"skillOverrides":{"invalid":"bogus"}}',
      );
      assert.deepEqual(yield* discoverSkillLocations(settings, workspace), localLocation);
      yield* writeLocalSettings(
        projectClaude,
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":true}}',
      );
      for (const cwd of [workspace, nestedWorkspace, aliased]) {
        assert.deepEqual(yield* discoverSkillLocations(settings, cwd), projectLocations);
      }
      yield* writeLocalSettings(projectClaude, '{"enabledPlugins":{"local@shop":["^1.0.0"]}}');
      assert.deepEqual(yield* discoverSkillLocations(settings, workspace), []);
    }),
  );

  it.effect("selects user installs outside the project and project installs in its worktrees", () =>
    Effect.gen(function* () {
      const { fs, path, tempDir, settings, workspace, review, projectLocations } =
        yield* makePluginScopes;
      yield* writeSettings(
        settings.homePath,
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":true}}',
      );
      const separateRepository = path.join(workspace, "separate");
      yield* fs.makeDirectory(path.join(separateRepository, ".git"), { recursive: true });
      for (const cwd of [undefined, path.join(tempDir, "elsewhere"), separateRepository]) {
        assert.deepEqual(yield* discoverSkillLocations(settings, cwd), [
          ["local:review", "user", review("managed")],
          ["plugin:review", "user", review("user")],
        ]);
      }
      const worktree = path.join(tempDir, "worktree");
      yield* addGitWorktree(workspace, worktree, "fixture");
      const linkedWorktree = path.join(tempDir, "linked-worktree");
      yield* fs.symlink(worktree, linkedWorktree);
      for (const cwd of [worktree, linkedWorktree]) {
        assert.deepEqual(yield* discoverSkillLocations(settings, cwd), projectLocations);
      }
    }),
  );

  it.effect("discovers skills from the current account's claude.ai synced plugins", () =>
    Effect.gen(function* () {
      const { path, tempDir: configDir } = yield* makeTempDir;
      const synced = path.join(configDir, "plugins", "synced");
      const organization = "11111111-2222-4333-8444-555555555555";
      const account = "66666666-7777-4888-9999-aaaaaaaaaaaa";
      const otherAccount = "77777777-8888-4999-aaaa-bbbbbbbbbbbb";
      const bucket = yield* writeSyncedPluginBucket(synced, `${organization}_${account}`);
      yield* writeSyncedPluginBucket(synced, `${organization}_${otherAccount}`, "-other-account");
      yield* writeOauthAccount(configDir, organization, account);

      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {})).map((skill) => [
          skill.name,
          skill.path,
        ]),
        [
          [
            "design:design-critique",
            path.join(
              bucket,
              "0f6a7c9e-1111-4222-8333-444444444444~g2",
              "skills",
              "design-critique",
              "SKILL.md",
            ),
          ],
          ["pstack:poteto-mode", path.join(bucket, "pstack", "skills", "poteto-mode", "SKILL.md")],
        ],
      );
      assert.deepEqual(
        yield* discoverSkillNames({ homePath: configDir }, undefined, {
          CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(configDir, "relocated-cache"),
        }),
        ["design:design-critique", "pstack:poteto-mode"],
      );
      assert.deepEqual(
        yield* discoverSkillNames({ homePath: configDir }, undefined, {
          CLAUDE_CODE_OAUTH_TOKEN: "token",
          CLAUDE_CODE_ACCOUNT_UUID: otherAccount,
        }),
        ["design:design-critique-other-account", "pstack:poteto-mode-other-account"],
      );
      yield* writeSettings(configDir, '{"enabledPlugins":{"pstack@synced":false}}');
      assert.deepEqual(yield* discoverSkillNames({ homePath: configDir }, undefined, {}), [
        "design:design-critique",
      ]);
      yield* writeSettings(configDir, '{"syncClaudeAiPlugins":false}');
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, undefined, {}), []);
    }),
  );

  it.effect("locks managed plugin names against inline copies and reads inherited dirs", () =>
    Effect.gen(function* () {
      const { workspace, dir } = yield* makeInlinePluginDirs;
      const settings = { homePath: dir("empty") };
      yield* writeManagedSettings(dir("program-files"), '{"enabledPlugins":{"acme@shop":true}}');
      assert.deepEqual(
        yield* discoverSkillNames(settings, workspace, {
          CLAUDE_CODE_PLUGIN_DIRS: [dir("named"), dir("unnamed")].join(";"),
          ProgramFiles: dir("program-files"),
        }),
        ["unnamed:lint"],
      );
      assert.deepEqual(
        yield* discoverSkillNames(settings, workspace, {
          CLAUDE_CODE_PLUGIN_DIRS: dir("inherited"),
        }),
        ["inherited:stale"],
      );
    }),
  );

  it.effect("discovers unregistered plugins inside the personal skills directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const live = path.join(tempDir, "live");
      const plugin = path.join(configDir, "skills", "demo-wrapper");
      yield* writeSkill(live, "review", "---\ndescription: Review changes.\n---\n");
      yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        '{"name":"demo-tools"}',
      );
      yield* fs.makeDirectory(path.join(plugin, "skills"));
      yield* fs.symlink(path.join(live, "review"), path.join(plugin, "skills", "review"));

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(
        skills.map(({ name, enabled, scope }) => ({ name, enabled, scope })),
        [{ name: "demo-tools:review", enabled: true, scope: "user" }],
      );
    }),
  );

  it.effect("adopts only the skills-directory plugins Claude loads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const writePlugin = Effect.fn(function* (root: string, skill: string, manifest: string) {
        yield* writeSkill(path.join(root, "skills"), skill, "# Skill");
        yield* fs.makeDirectory(path.join(root, ".claude-plugin"));
        yield* fs.writeFileString(path.join(root, ".claude-plugin", "plugin.json"), manifest);
      });
      for (const [folder, manifest] of [
        ["default-off", '{"name":"default-off","defaultEnabled":false}'],
        ["invalid-default", '{"name":"invalid-default","defaultEnabled":"no"}'],
        ["opted-in", '{"name":"opted-in","defaultEnabled":false}'],
        ["root-skill", '{"name":"rooted","skills":["./"]}'],
        ["taken", '{"name":"taken"}'],
        ["turned-off", '{"name":"turned-off"}'],
        ["unnamed", "{}"],
      ] as const) {
        yield* writePlugin(path.join(configDir, "skills", folder), "review", manifest);
      }
      yield* writeSkill(path.join(configDir, "skills"), "root-skill", "# Root");
      const installPath = path.join(tempDir, "installed");
      yield* writePlugin(installPath, "installed", '{"name":"taken"}');
      yield* fs.makeDirectory(path.join(configDir, "plugins"));
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "taken@shop": [{ scope: "user", installPath }] } }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          enabledPlugins: {
            "opted-in@skills-dir": true,
            "taken@shop": true,
            "turned-off@skills-dir": false,
          },
        }),
      );
      const programFiles = path.join(tempDir, "program-files");
      const managedDir = path.join(programFiles, "ClaudeCode");
      yield* fs.makeDirectory(managedDir, { recursive: true });
      const namesUnder = Effect.fn(function* (managed: unknown) {
        yield* fs.writeFileString(
          path.join(managedDir, "managed-settings.json"),
          JSON.stringify(managed),
        );
        const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
          ProgramFiles: programFiles,
        });
        return skills.map((skill) => skill.name);
      });

      const adopted = ["opted-in:review", "root-skill", "rooted:review", "taken:installed"];
      for (const managed of [
        {},
        { strictPluginOnlyCustomization: [] },
        { strictKnownMarketplaces: [{ source: "skills-dir" }] },
      ]) {
        assert.deepEqual(yield* namesUnder(managed), adopted, JSON.stringify(managed));
      }
      for (const managed of [
        { strictPluginOnlyCustomization: ["hooks"] },
        { strictPluginOnlyCustomization: true },
        { strictKnownMarketplaces: [] },
        { blockedMarketplaces: [{ source: "skills-dir" }] },
      ]) {
        assert.deepEqual(
          yield* namesUnder(managed),
          ["root-skill", "taken:installed"],
          JSON.stringify(managed),
        );
      }
      assert.deepEqual(yield* namesUnder({ enabledPlugins: { "rooted@shop": false } }), [
        "opted-in:review",
        "root-skill",
        "taken:installed",
      ]);
    }),
  );

  it.effect("discovers plugin skills enabled only by the --settings launch arg", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "config");
      const plugin = path.join(configDir, "plugins", "cache", "shop", "work", "1.0.0");
      yield* writeSkill(path.join(plugin, "skills"), "deploy", "# Deploy");
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "work@shop": [{ scope: "user", installPath: plugin }] } }),
      );
      const settingsPath = path.join(tempDir, "work-settings.json");
      yield* fs.writeFileString(settingsPath, '{"enabledPlugins":{"work@shop":true}}');

      const skills = yield* discoverClaudeSkills({
        homePath: configDir,
        launchArgs: `--settings ${settingsPath}`,
      });
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["work:deploy"],
      );

      // --settings outranks the project's local file and yields to managed policy.
      const workspace = path.join(tempDir, "workspace");
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      const disabled = '{"enabledPlugins":{"work@shop":false}}';
      yield* fs.writeFileString(path.join(workspace, ".claude", "settings.local.json"), disabled);
      const programFiles = path.join(tempDir, "ProgramFiles");
      const config = { homePath: configDir, launchArgs: `--settings ${settingsPath}` };
      const environment = { ProgramFiles: programFiles };
      assert.deepEqual(
        (yield* discoverClaudeSkills(config, workspace, environment)).map((skill) => skill.name),
        ["work:deploy"],
      );
      yield* fs.makeDirectory(path.join(programFiles, "ClaudeCode"), { recursive: true });
      yield* fs.writeFileString(
        path.join(programFiles, "ClaudeCode", "managed-settings.json"),
        disabled,
      );
      assert.deepEqual(yield* discoverClaudeSkills(config, workspace, environment), []);
    }),
  );

  it.effect("discovers inline plugins from --plugin-dir launch args", () =>
    Effect.gen(function* () {
      const { workspace, configDir, dir } = yield* makeInlinePluginDirs;
      yield* writeSettings(configDir, { enabledPlugins: { "muted@inline": false } });

      const launchArgs = `--plugin-dir ${dir("named")} --plugin-dir=unnamed --model sonnet --plugin-dir ${dir("bundle")} --plugin-dir muted`;
      const skills = yield* discoverClaudeSkills({ homePath: configDir, launchArgs }, workspace);
      assert.deepEqual(
        skills.map(({ name, scope, description }) => ({ name, scope, description })),
        inlinePluginSkills,
      );
      // Without a cwd, a relative --plugin-dir has nothing to resolve against.
      assert.deepEqual(yield* discoverSkillNames({ homePath: configDir, launchArgs }), [
        "acme:qa",
        "tools:fmt",
      ]);
    }),
  );

  it.effect("discovers user and project skills with frontmatter metadata", () =>
    Effect.gen(function* () {
      const { path, tempDir, configDir } = yield* makeClaudeHome;
      const workspace = path.join(tempDir, "workspace");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "codex-review",
        [
          "---",
          "name: codex-review",
          "description: Ask Codex for a review.",
          "---",
          "",
          "# Body",
        ].join("\n"),
      );
      yield* writeSkill(
        path.join(workspace, ".claude", "skills"),
        "deploy",
        ["---", "name: deploy", "description: Deploy the app.", "---", "", "# Deploy"].join("\n"),
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(skills, [
        {
          name: "codex-review",
          path: path.join(configDir, "skills", "codex-review", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "Ask Codex for a review.",
        },
        {
          name: "deploy",
          path: path.join(workspace, ".claude", "skills", "deploy", "SKILL.md"),
          enabled: true,
          scope: "project",
          description: "Deploy the app.",
        },
      ]);
    }),
  );

  it.effect(
    "prefers user skills over project ones on collisions, even with a stray .agents copy",
    () =>
      Effect.gen(function* () {
        const { configDir, workspace, userDeploy } = yield* makeDeployCollision;
        assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, workspace), [
          userDeploy,
        ]);
      }),
  );

  it.effect("prefers managed skills and settings over user ones on collisions", () =>
    Effect.gen(function* () {
      const { path, tempDir, configDir, workspace, userDeploy } = yield* makeDeployCollision;
      const settings = { homePath: configDir };
      const programFiles = path.join(tempDir, "Program Files");
      const programData = path.join(tempDir, "ProgramData");
      yield* writeSkill(
        path.join(programData, "ClaudeCode", ".claude", "skills"),
        "legacy-only",
        "# Legacy skills must not be discovered",
      );
      yield* writeManagedSettings(programData, '{"skillOverrides":{"deploy":"off"}}');
      for (const ProgramFiles of [undefined, "", programFiles]) {
        const legacySkills = yield* discoverClaudeSkills(settings, workspace, {
          PROGRAMDATA: programData,
          ...(ProgramFiles !== undefined ? { ProgramFiles } : {}),
        });
        assert.deepEqual(legacySkills, [{ ...userDeploy, enabled: false }]);
      }
      const managedSkillsDir = path.join(programFiles, "ClaudeCode", ".claude", "skills");
      yield* writeDeploySkill(managedSkillsDir, "Managed deploy.");
      yield* writeSettings(configDir, '{"skillOverrides":{"deploy":"off"}}');
      yield* writeManagedSettings(programFiles, '{"skillOverrides":{"deploy":"on"}}');
      const managedSkills = yield* discoverClaudeSkills(settings, workspace, {
        ProgramFiles: programFiles,
        PROGRAMDATA: programData,
      });

      assert.deepEqual(managedSkills, [
        {
          ...userDeploy,
          path: path.join(managedSkillsDir, "deploy", "SKILL.md"),
          description: "Managed deploy.",
        },
      ]);
      assert.deepEqual(
        yield* discoverClaudeSkills(settings, workspace, {
          PROGRAMFILES: ` ${programFiles} `,
          PROGRAMDATA: programData,
        }),
        managedSkills,
      );
    }),
  );

  it.effect("recovers colon-bearing descriptions with invocation metadata intact", () =>
    Effect.gen(function* () {
      const { path, configDir } = yield* makeClaudeHome;

      for (const [description, comment, extraLine] of [
        [
          "Browser automation + AI test authoring via kane-cli: run browser objectives, ...",
          "",
          "",
        ],
        ['Read C:\\skills\\guide#tag: continue with "quoted".', " # trailing: comment", ""],
        ["Run: now", "   ", "foo:bar: [baz]"],
        ["Steps:", "   ", ""],
      ] as const) {
        yield* writeSkill(
          path.join(configDir, "skills"),
          "kane-cli",
          [
            "---",
            "name: frontmatter-alias",
            `description: ${description}${comment}`,
            ...(extraLine ? [extraLine] : []),
            "allowed-tools: [Read, Write]",
            "disable-model-invocation: yes",
            "user-invocable: no",
            "---",
          ].join("\n"),
        );

        const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined);

        assert.deepEqual(skills, [
          {
            name: "kane-cli",
            path: path.join(configDir, "skills", "kane-cli", "SKILL.md"),
            enabled: true,
            scope: "user",
            description,
            userInvocationOnly: true,
            userInvocable: false,
          },
        ]);
      }
    }),
  );

  it.effect("recovers skills whose frontmatter uses YAML special characters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const skillsDir = path.join(configDir, "skills");
      const cases = [
        [
          "beta-backtick",
          "---\r\nname: beta-backtick\r\ndescription: [Beta] Run `check` now\r\n---\r\n",
          "[Beta] Run `check` now",
          undefined,
        ],
        [
          "comment-description",
          "---\nname: comment-description\ndescription: # optional description\nargument-hint: [filename] [format]\n---\n",
          undefined,
          undefined,
        ],
        [
          "hidden-hint",
          "---\nname: hidden-hint\ndescription: Internal helper\nuser-invocable: false # hide\nargument-hint: [filename] [format]\n---\n",
          "Internal helper",
          false,
        ],
        [
          "multiline-hint",
          "---\nname: multiline-hint\ndescription: |\n  Line one\n  Line two\nargument-hint: [filename] [format]\n---\n",
          "Line one\nLine two",
          undefined,
        ],
        [
          "tagged-hidden",
          "---\nname: tagged-hidden\ndescription: Internal helper\nuser-invocable: !!bool false\nargument-hint: [filename] [format]\n---\n",
          "Internal helper",
          false,
        ],
      ] as const;
      for (const [name, content] of cases) yield* writeSkill(skillsDir, name, content);
      const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined);
      assert.deepEqual(
        skills.map(({ name, description, userInvocable }) => ({
          name,
          description,
          userInvocable,
        })),
        cases.map(([name, , description, userInvocable]) => ({
          name,
          description,
          userInvocable,
        })),
      );
    }),
  );

  it.effect("honors CLAUDE_CONFIG_DIR from the environment when homePath is unset", () =>
    Effect.gen(function* () {
      const { path, tempDir } = yield* makeTempDir;
      const environmentConfigDir = path.join(tempDir, "env-config");

      yield* writeSkill(
        path.join(environmentConfigDir, "skills"),
        "env-skill",
        ["---", "name: env-skill", "description: From env config dir.", "---"].join("\n"),
      );

      const names = yield* discoverSkillNames({ homePath: "" }, undefined, {
        CLAUDE_CONFIG_DIR: environmentConfigDir,
      });

      assert.deepEqual(names, ["env-skill"]);

      const explicitHome = path.join(tempDir, "explicit-home");
      yield* writeSkill(
        path.join(explicitHome, "skills"),
        "explicit-skill",
        ["---", "name: explicit-skill", "---"].join("\n"),
      );
      const explicitNames = yield* discoverSkillNames({ homePath: explicitHome }, undefined, {
        CLAUDE_CONFIG_DIR: environmentConfigDir,
      });
      assert.deepEqual(explicitNames, ["explicit-skill"]);
    }),
  );

  it.effect("disables skills switched off by skillOverrides", () =>
    Effect.gen(function* () {
      const { path, tempDir, configDir } = yield* makeClaudeHome;
      const workspace = path.join(tempDir, "workspace");

      for (const name of ["kept", "off-by-user", "off-by-project"]) {
        yield* writeSkill(path.join(configDir, "skills"), name, namedSkill(name));
      }

      yield* writeSettings(
        configDir,
        '{ "skillOverrides": { "off-by-user": "off", "kept": "on" } }',
      );
      yield* writeSettings(
        path.join(workspace, ".claude"),
        '{ "skillOverrides": { "off-by-project": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(skillEnablement(skills), [
        ["kept", true],
        ["off-by-project", false],
        ["off-by-user", false],
      ]);
    }),
  );

  // regression: #9128 skills picked from the composer did not run
  it.effect("switches a skill off by its directory name", () =>
    Effect.gen(function* () {
      const skills = yield* discoverUserSkills(
        { "probe-alias": "probe-alias-frontmatter" },
        '{ "skillOverrides": { "probe-alias": "off" } }',
      );

      assert.deepEqual(skillEnablement(skills), [["probe-alias", false]]);
    }),
  );
});
