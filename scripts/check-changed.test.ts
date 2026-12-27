// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputCategories,
  compactStepOutput,
  crossFileTests,
  runSteps,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

describe("check:changed", () => {
  it("selects checkpoint fixture tests for shared build ownership dependencies", () => {
    const expected = [
      "scripts/lastcode-checkpoint-lifecycle.test.ts",
      "scripts/lastcode-checkpoint-publication.test.ts",
    ];
    for (const file of [
      "packages/shared/src/generatedBuildOwnership.ts",
      "packages/shared/src/nativeFileSystem.ts",
    ]) {
      assert.deepStrictEqual(crossFileTests([file]), expected);
    }
    assert.deepStrictEqual(crossFileTests(["packages/shared/src/String.ts"]), []);
  });

  it("checks checkpoint behavior when only an extracted module changes", () => {
    assert.deepStrictEqual(crossFileTests(["scripts/lastcode-checkpoint/nightly.ts"]), [
      "scripts/lastcode-checkpoint.test.ts",
    ]);
  });

  it("checks checkpoint subprocesses when their launcher, runtime or fixture changes", () => {
    for (const file of [
      "scripts/lastcode-checkpoint-lifecycle.fixture.ts",
      "scripts/lastcode-checkpoint-supervisor.mjs",
      "scripts/lastcode-checkpoint/validation.ts",
      "scripts/lastcode-local-ci.ts",
      "scripts/lib/lastcode-checkpoint-ci-runtime.ts",
      "scripts/lib/lastcode-ci-workspace-test.ts",
    ]) {
      assert.include(crossFileTests([file]), "scripts/lastcode-checkpoint-lifecycle.test.ts");
    }
  });

  it("checks the pre-preview migration ledger when the registry changes", () => {
    assert.deepStrictEqual(crossFileTests(["apps/server/src/persistence/Migrations.ts"]), [
      "apps/server/src/persistence/reconcileV2PreviewMigration.test.ts",
    ]);
  });

  it("checks real orchestration intake when reference authority or projection changes", () => {
    const expected = [
      "apps/server/src/orchestration-v2/runtimeLayer.test.ts",
      "apps/server/src/mcp/ThreadCommunication.delegate-completion.lastcode.test.ts",
    ];
    for (const file of [
      "apps/server/src/threadReadAuthority/Admission.ts",
      "apps/server/src/threadReadAuthority/Store.ts",
      "apps/server/src/orchestration-v2/EventSink.ts",
      "apps/server/src/orchestration-v2/ThreadMessageIntake.ts",
      "packages/shared/src/composerContextReferences.ts",
    ]) {
      assert.deepStrictEqual(crossFileTests([file]), expected);
    }
    assert.deepStrictEqual(crossFileTests(["apps/server/src/project/ProjectService.ts"]), []);
  });

  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

const fixtureNightly = "v0.1.0-nightly.20250101.1";
const fixtureInstallableTag = `lastcode/checkpoint/${fixtureNightly}`;
const migrationPreflight = "scripts/lastcode-checkpoint-migration-preflight.ts";

function launcherFixture(nativeLauncher = false) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-checkpoint-recovery.ts",
    "scripts/check-changed-command.ts",
    "scripts/check-changed-output.ts",
    "scripts/lastcode-checkpoint-supervisor.mjs",
    "scripts/lib/lastcode-checkpoint-ci-runtime.ts",
    "scripts/lib/lastcode-ci-workspace-test.ts",
    "scripts/lib/lastcode-ci-process.ts",
    "scripts/lib/lastcode-ci-worker.mjs",
    "scripts/lib/lastcode-installable-tag.ts",
    "scripts/lastcode-i18n-order.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(migrationPreflight, "export {};\n");
  write(".gitignore", "node_modules/\nrecords.jsonl\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write(
    "package.json",
    JSON.stringify({ type: "module", engines: { node: process.versions.node } }),
  );
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    const records = process.env.RECORDS ?? path.resolve(import.meta.dirname, '../../records.jsonl');
    fs.appendFileSync(records, JSON.stringify({ args, cwd: process.cwd(), ...(process.env.VITE_LASTCODE_CHECKPOINT_MIN_TEST_TIMEOUT_MS || args[0] === "test" ? { path: process.env.PATH, ambient: process.env.RECOVERY_AMBIENT, workerLimit: process.env.VITEST_MAX_WORKERS, globalGitConfig: process.env.GIT_CONFIG_GLOBAL } : {}) }) + '\\n');
    if (process.env.FAIL_STEP === 'mutate' && args[0] === 'exec') fs.appendFileSync(process.env.MUTATE_SOURCE, '// concurrent edit\\n');
    if (args[0] === process.env.FAIL_STEP && process.env.NOISY_STEP !== args[0]) console.log('schema suggestion\\n'.repeat(4000) + 'error TS2322: fixture type mismatch');
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (args.join(' ') === 'exec effect-tsgo vp check' && process.env.CHECK_FAILURE_FILE) {
      console.error('Format check failed: ' + process.env.CHECK_FAILURE_FILE);
      if (process.env.NOISY_STEP === args[0]) {
        console.error('earlier lint output\\n'.repeat(800));
        console.error('error: more diagnostics');
        console.error('lint output line\\n'.repeat(60));
      }
      process.exit(23);
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    process.exitCode = args[0] === process.env.FAIL_STEP ? 23 : 0;
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    nativeLauncher
      ? NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8")
      : NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
          "vitePlusCommand(args, platform)",
          'vitePlusCommand(args, "win32")',
        ),
  );
  write(
    "node_modules/.bin/vp",
    `#!/bin/sh\nexec '${process.execPath}' '${root}/node_modules/vite-plus/cli.js' "$@"\n`,
  );
  NodeFS.chmodSync(NodePath.join(root, "node_modules/.bin/vp"), 0o755);
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records.jsonl");
  NodeFS.writeFileSync(records, "");
  return {
    root,
    source,
    write,
    git: (...args: Array<string>) =>
      git(...args)
        .toString()
        .trim(),
    run(
      failStep = "",
      args: ReadonlyArray<string> = ["HEAD"],
      extraEnv: Record<string, string> = {},
    ) {
      const runtime: Array<string> = [];
      if (args.includes("--checkpoint-recovery-files")) {
        runtime.push("--checkpoint-service-node", process.execPath);
        if (!args.includes("--checkpoint-ci-source"))
          runtime.push("--checkpoint-ci-source", "HEAD");
        const onto = args[args.indexOf("--onto") + 1];
        if (args.includes("--onto") && onto && !args.includes("--checkpoint-installable-tag")) {
          git("tag", "--force", fixtureNightly, onto);
          runtime.push("--checkpoint-installable-tag", fixtureInstallableTag);
        }
      }
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...args, ...runtime],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            PATH: `${root}/node_modules/.bin:${process.env.PATH ?? ""}`,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{
      args: Array<string>;
      cwd: string;
      path?: string;
      ambient?: string;
      workerLimit?: string;
      globalGitConfig?: string;
    }> =>
      NodeFS.readFileSync(records, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("invalidates cached checks for same-size tracked binary edits", () => {
  using project = launcherFixture();
  const run = () => {
    const result = project.run("", ["HEAD", "--compact"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };

  project.write(project.source, "a\0b");
  expect(run()).toContain("cache: updated");
  expect(run()).toContain("cache: hit");
  project.write(project.source, "a\0c");
  expect(run()).toContain("cache: updated");
});

it("checks format and lint across the replay and scopes tests to repairs", () => {
  using project = launcherFixture(true);
  const test = project.source.replace(/\.ts$/, ".test.ts");
  const unrelated = "packages/example/unrelated.ts";
  project.write(test, "export {};\n");
  project.write(unrelated, "export const unrelated=true;\n");
  project.write("scripts/lastcode-main-write-lock.test.ts", "export {};\n");
  project.write("packages/shared/src/worktreeSuspension.test.ts", "export {};\n");
  project.git("add", ".");
  project.git("commit", "-m", "completed replay");
  const files = "node_modules/recovery-files.txt";
  project.write(files, `${project.source}\npackages/example/package.json\n${project.source}\n`);
  const args = ["--checkpoint-recovery-files", files, "--baseline", "HEAD^", "--onto", "HEAD^"];
  const rejected = project.run("", args, { CHECK_FAILURE_FILE: unrelated });
  expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1);
  expect(rejected.stdout).toContain(`Format check failed: ${unrelated}`);
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
  const result = project.run("", args, {
    PATH: `${project.root}/node_modules/.bin:${process.env.PATH ?? ""}:/ambient-test-path`,
    RECOVERY_AMBIENT: "interactive shell only",
    VITEST_MAX_WORKERS: "3",
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  const commands = calls.map(({ args }) => args);
  for (const [workspace, canary, testName] of [
    [
      "@t3tools/scripts",
      "lastcode-main-write-lock.test.ts",
      "reports primary and retained-lock failures after",
    ],
    [
      "@t3tools/shared",
      "src/worktreeSuspension.test.ts",
      "round-trips a complete native scratch folder",
    ],
  ] as const) {
    const call = calls.findLast(({ args, path }) => path && args.includes(workspace));
    expect(call?.args).toEqual([
      "run",
      "--filter",
      workspace,
      "--fail-if-no-match",
      "--no-cache",
      "--concurrency-limit",
      "1",
      "test",
      "--maxWorkers=2",
      "--maxConcurrency=1",
      canary,
      "-t",
      testName,
    ]);
    expect(call?.path?.startsWith(`${project.root}/node_modules/.bin:`)).toBe(true);
    expect(call?.path).not.toContain("/ambient-test-path");
    expect(call?.ambient).toBeUndefined();
    expect(call?.globalGitConfig).toContain("lastcode-preflight-");
  }
  expect(result.stdout).not.toContain("cache:");
  expect(commands).toContainEqual(["exec", "effect-tsgo", "vp", "check"]);
  expect(commands).toContainEqual(["run", "knip:check"]);
  const focused = calls.findLast(({ args }) => args[0] === "test");
  expect(focused?.args).toEqual(["test", "run", "--passWithNoTests", test]);
  expect(focused?.ambient).toBe("interactive shell only");
  expect(focused?.workerLimit).toBe("3");
  expect(
    commands.some(
      ([command = "", ...args]) =>
        args.includes(unrelated) || ["fmt", "install", "lint"].includes(command),
    ),
  ).toBe(false);
  const rejectedAfterPass = project.run("", [...args, "--compact"], {
    CHECK_FAILURE_FILE: unrelated,
    NOISY_STEP: "exec",
  });
  expect(rejectedAfterPass.status, rejectedAfterPass.stdout + rejectedAfterPass.stderr).toBe(1);
  expect(rejectedAfterPass.stdout).toContain("error: more diagnostics");
  const logPath = /Full log: (.+)/.exec(rejectedAfterPass.stdout)?.[1];
  expect(logPath, rejectedAfterPass.stdout).toBeDefined();
  expect(NodeFS.readFileSync(logPath!, "utf8")).toContain(`Format check failed: ${unrelated}`);
  // This pass cannot satisfy an ordinary changed-file gate, even at the same HEAD.
  const ordinary = project.run("", ["HEAD^"]);
  expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
  expect(ordinary.stdout).not.toContain("Nothing changed since the last passing run");
  expect(project.calls().map(({ args }) => args)).toContainEqual(["run", "knip:check"]);
});

it("stops before replay checks when the pinned publication tooling rejects the candidate", () => {
  using project = launcherFixture(true);
  project.write(
    migrationPreflight,
    'throw new Error("LastCode migration 11_ActionResumeRuns changed after release.");\n',
  );
  project.git("add", ".");
  project.git("commit", "-m", "pin publication tooling");
  const tooling = project.git("rev-parse", "HEAD");
  project.write(migrationPreflight, "export {};\n");
  project.git("add", ".");
  project.git("commit", "-m", "complete replay with different tooling");
  const files = "node_modules/recovery-files.txt";
  project.write(files, `${project.source}\n`);

  const result = project.run("", [
    "--checkpoint-recovery-files",
    files,
    "--baseline",
    tooling,
    "--onto",
    tooling,
    "--checkpoint-ci-source",
    tooling,
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("LastCode migration 11_ActionResumeRuns changed after release.");
  expect(project.calls()).toEqual([]);
});

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toMatchObject({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      "packages/example",
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it.each(["exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  const summary = result.stdout.slice(result.stdout.indexOf("check:changed summary"));
  const logPath = /Full log: (.+)/.exec(summary)?.[1];
  expect(logPath, summary).toBeDefined();
  const fullLog = NodeFS.readFileSync(logPath!, "utf8");
  expect(fullLog).toContain(`fixture stdout: ${step}`);
  expect(fullLog).toContain(`fixture stderr: ${step}`);
  expect(fullLog.replace(`fixture stderr: ${step}\n`, "")).toContain(
    "schema suggestion\n".repeat(4000),
  );
  expect(fullLog).toContain("error TS2322: fixture type mismatch");
  expect(result.stdout).toContain("error TS2322: fixture type mismatch");
  expect(result.stdout.length).toBeLessThan(16000);
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed cache categories", () => {
  const base: InputCategoryDigests = {
    tracked: "a",
    untracked: "a",
    generated: "a",
    declarations: "a",
    env: "a",
    install: "a",
  };
  expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
    "generated files",
    "declarations",
  ]);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["HEAD", "--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["HEAD", "--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["HEAD", "--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["HEAD", "--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["HEAD", "--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["HEAD", "--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords.jsonl\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["HEAD", "--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("checks every integrated repair against a pinned snapshot across rewritten carry history", () => {
  using project = launcherFixture();
  const baseline = project.git("rev-parse", "HEAD");
  const rewritten = project.git("commit-tree", "HEAD^{tree}", "-m", "compiled carry snapshot");
  project.git("checkout", "-B", "compiled", rewritten);
  project.write(project.source, "export const value = 2;\n");
  project.git("add", ".");
  project.git("commit", "-m", "first integrated repair");
  project.git("checkout", "-b", "delegated-repair");
  const delegated = "packages/example/delegated.ts";
  project.write(delegated, "export const repaired = true;\n");
  project.git("add", ".");
  project.git("commit", "-m", "delegated repair");
  project.git("checkout", "compiled");
  const final = "packages/example/final.ts";
  project.write(final, "export const finalRepair = true;\n");
  project.git("add", ".");
  project.git("commit", "-m", "last child repair");
  project.git("merge", "--no-ff", "delegated-repair", "-m", "integrate repair batch");
  const candidate = project.git("rev-parse", "HEAD");
  // A last-patch check omits the earlier repair; these endpoints have no merge base.
  expect(project.git("diff", "--name-only", "HEAD^", "HEAD")).not.toContain(project.source);
  const result = project.run("", ["--baseline", baseline, "--candidate", candidate]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain(baseline);
  expect(result.stdout).toContain(candidate);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")?.args).toEqual([
    "exec",
    "effect-tsgo",
    "vp",
    "check",
    "--no-fmt",
    "--no-error-on-unmatched-pattern",
    "packages/example",
  ]);
  expect(calls.find(({ args }) => args[0] === "fmt")?.args).toEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    delegated,
    final,
    project.source,
  ]);
});

it.each([
  {
    name: "recovery with a ref",
    args: ["HEAD", "--checkpoint-recovery-files", "node_modules/paths.txt"],
    message: "cannot be combined",
  },
  {
    name: "recovery without a baseline",
    args: ["--checkpoint-recovery-files", "node_modules/paths.txt"],
    message: "requires --baseline <pre-replay-head>",
  },
  {
    name: "recovery without its upstream",
    args: ["--checkpoint-recovery-files", "node_modules/paths.txt", "--baseline", "HEAD"],
    message: "requires --onto <replay-upstream-head>",
  },
  {
    name: "upstream without recovery files",
    args: ["--onto", "HEAD"],
    message: "--onto requires --checkpoint-recovery-files",
  },
  {
    name: "invalid recovery path",
    args: [
      "--checkpoint-recovery-files",
      "node_modules/paths.txt",
      "--baseline",
      "HEAD",
      "--onto",
      "HEAD",
    ],
    paths: "packages/example/typo.ts\n",
    message: "unknown recovery path(s): packages/example/typo.ts",
  },
  {
    name: "legitimately deleted recovery path",
    args: [
      "--checkpoint-recovery-files",
      "node_modules/paths.txt",
      "--baseline",
      "HEAD^",
      "--onto",
      "HEAD^",
    ],
    deleted: true,
    message: "checkpoint recovery",
    expectedStatus: 0,
  },
  {
    name: "upstream-introduced file deleted by replay",
    args: [
      "--checkpoint-recovery-files",
      "node_modules/paths.txt",
      "--baseline",
      "HEAD~2",
      "--onto",
      "HEAD^",
    ],
    deleted: true,
    introduced: true,
    message: "checkpoint recovery",
    expectedStatus: 0,
  },
  {
    name: "surviving test beside a deleted source",
    args: [
      "--checkpoint-recovery-files",
      "node_modules/paths.txt",
      "--baseline",
      "HEAD^",
      "--onto",
      "HEAD^",
    ],
    deleted: true,
    neighbor: true,
    message: "checkpoint recovery",
    expectedStatus: 0,
  },
  {
    name: "empty recovery path list",
    args: [
      "--checkpoint-recovery-files",
      "node_modules/paths.txt",
      "--baseline",
      "HEAD",
      "--onto",
      "HEAD",
    ],
    paths: "\n",
    message: "recovery file list must contain",
  },
  {
    name: "missing candidate",
    args: ["--baseline", "HEAD"],
    message: "use --baseline and --candidate together",
  },
  {
    name: "missing baseline",
    args: ["--candidate", "HEAD"],
    message: "use --baseline and --candidate together",
  },
  {
    name: "positional ref",
    args: ["HEAD", "--baseline", "HEAD", "--candidate", "HEAD"],
    message: "without a positional ref",
  },
  {
    name: "invalid baseline",
    args: ["--baseline", "missing-commit", "--candidate", "HEAD"],
    message: "git rev-parse",
  },
  {
    name: "invalid candidate",
    args: ["--baseline", "HEAD", "--candidate", "missing-commit"],
    message: "git rev-parse",
  },
])(
  "validates $name before running scoped checks",
  ({ args, message, paths, deleted, introduced, neighbor, expectedStatus = 1 }) => {
    using project = launcherFixture(true);
    if (paths !== undefined) project.write("node_modules/paths.txt", paths);
    const source = introduced ? "packages/example/new-upstream.ts" : project.source;
    const test = source.replace(/\.ts$/, ".test.ts");
    if (introduced) {
      project.write(source, "export const upstream = true;\n");
      project.git("add", ".");
      project.git("commit", "-m", "upstream introduces a source");
    }
    if (neighbor) {
      project.write(test, "export {};\n");
      project.git("add", ".");
    }
    if (deleted) {
      project.git("rm", "--", source);
      project.git("commit", "-m", "delete conflicted source during replay");
      project.write("node_modules/paths.txt", `${source}\n`);
    }
    const result = project.run("", args);
    expect(result.status, result.stdout + result.stderr).toBe(expectedStatus);
    expect(result.stdout + result.stderr).toContain(message);
    if (expectedStatus !== 0) expect(project.calls()).toEqual([]);
    else {
      expect(project.calls().map(({ args }) => args)).toContainEqual([
        "exec",
        "effect-tsgo",
        "vp",
        "check",
      ]);
      if (neighbor) {
        expect(project.calls().map(({ args }) => args)).toContainEqual([
          "test",
          "run",
          "--passWithNoTests",
          test,
        ]);
      }
    }
  },
);

it.each(["tracked", "untracked", "wrong HEAD", "rebase", "merge"])(
  "rejects an incomplete candidate: %s",
  (kind) => {
    using project = launcherFixture();
    const candidate = project.git("rev-parse", "HEAD");
    if (kind === "tracked") project.write(project.source, "export const value = 2;\n");
    if (kind === "untracked") project.write("unfinished.ts", "unfinished\n");
    if (kind === "wrong HEAD") {
      project.git("commit", "--allow-empty", "-m", "another candidate");
    }
    if (kind === "rebase") project.write(".git/rebase-merge/head-name", "refs/heads/compiled");
    if (kind === "merge") project.write(".git/MERGE_HEAD", candidate + "\n");
    const result = project.run("", ["--baseline", candidate, "--candidate", candidate]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toContain(
      kind === "wrong HEAD"
        ? "is not checkout HEAD"
        : kind === "rebase" || kind === "merge"
          ? "finish the pending Git operation"
          : "requires a clean checkout",
    );
    expect(project.calls()).toEqual([]);
  },
);

it("rejects a candidate changed while the checks run", () => {
  using project = launcherFixture();
  const baseline = project.git("rev-parse", "HEAD");
  project.write(project.source, "export const value = 2;\n");
  project.git("add", ".");
  project.git("commit", "-m", "integrated repair");
  const candidate = project.git("rev-parse", "HEAD");
  const result = project.run("mutate", ["--baseline", baseline, "--candidate", candidate], {
    MUTATE_SOURCE: project.source,
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain("requires a clean checkout");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});
