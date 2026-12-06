import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverClaudeSkills } from "./ClaudeSkills.ts";

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath));
  const homePath = path.join(root, "home");
  const project = path.join(root, "project");
  const nested = path.join(project, "nested");
  const alias = path.join(root, "alias");
  const worktree = path.join(root, "worktree");
  const worktreeAlias = path.join(root, "worktree-alias");
  const worktreeGitDir = path.join(project, ".git", "worktrees", "fixture");
  yield* fs.makeDirectory(nested, { recursive: true });
  yield* fs.makeDirectory(worktree);
  yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
  yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
  yield* fs.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
  yield* fs.writeFileString(path.join(worktreeGitDir, "gitdir"), path.join(worktree, ".git"));
  yield* fs.symlink(project, alias);
  yield* fs.symlink(worktree, worktreeAlias);
  return {
    fs,
    path,
    homePath,
    project,
    projectDirectories: [project, nested, alias],
    worktreeDirectories: [worktree, worktreeAlias],
  };
});

const makePlugin = Effect.fn(function* (homePath: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const installPath = path.join(homePath, "plugins", name);
  const skillDir = path.join(installPath, "skills", "check");
  const skillPath = path.join(skillDir, "SKILL.md");
  const description = `Run the ${name} check.`;
  yield* fs.makeDirectory(skillDir, { recursive: true });
  yield* fs.writeFileString(
    skillPath,
    `---\ndescription: ${description}\ndisable-model-invocation: true\nuser-invocable: false\n---\n`,
  );
  return {
    installPath,
    expectedSkill: {
      name: `${name}:check`,
      path: skillPath,
      scope: "project",
      enabled: true,
      description,
      userInvocationOnly: true,
      userInvocable: false,
    },
  };
});

it.layer(NodeServices.layer)("Claude plugin skill metadata", (it) => {
  it.effect(
    "preserves complete skill results across project settings and working directories",
    () =>
      Effect.gen(function* () {
        const { fs, path, homePath, project, projectDirectories, worktreeDirectories } =
          yield* makeProject;
        const review = yield* makePlugin(homePath, "review");
        const lint = yield* makePlugin(homePath, "lint");
        yield* fs.writeFileString(
          path.join(homePath, "plugins", "installed_plugins.json"),
          JSON.stringify({
            plugins: {
              "review@shop": [
                { scope: "project", projectPath: project, installPath: review.installPath },
              ],
              "lint@shop": [
                { scope: "project", projectPath: project, installPath: lint.installPath },
              ],
            },
          }),
        );
        const settingsDir = path.join(project, ".claude");
        yield* fs.makeDirectory(settingsDir);
        yield* fs.writeFileString(
          path.join(settingsDir, "settings.json"),
          '{"enabledPlugins":{"review@shop":true}}',
        );
        // An empty managed-directory environment keeps discovery off host policy.
        const discover = (cwd: string) =>
          discoverClaudeSkills({ homePath }, cwd, {}).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
          );
        const localSettings = path.join(settingsDir, "settings.local.json");
        assert.deepEqual(yield* discover(project), [review.expectedSkill]);
        yield* fs.writeFileString(
          localSettings,
          '{"enabledPlugins":{"review@shop":false,"lint@shop":true},"skillOverrides":{"invalid":"bogus"}}',
        );
        assert.deepEqual(yield* discover(project), [review.expectedSkill]);
        const bothPlugins = '{"enabledPlugins":{"lint@shop":true,"review@shop":true}}';
        yield* fs.writeFileString(localSettings, bothPlugins);
        const expected = [lint.expectedSkill, review.expectedSkill];
        for (const cwd of projectDirectories) {
          assert.deepEqual(yield* discover(cwd), expected);
        }
        yield* fs.writeFileString(path.join(homePath, "settings.json"), bothPlugins);
        for (const cwd of worktreeDirectories) {
          assert.deepEqual(yield* discover(cwd), expected);
        }
      }),
  );
});
