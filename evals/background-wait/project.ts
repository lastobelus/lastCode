// oxlint-disable effecttsgo/node-builtin-import -- The eval harness reads local fixtures and emits diagnostic output outside the app runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Scenario } from "./cases.ts";
import { projectNotes } from "./cases.ts";
import type { FixtureConfig } from "./fixture-script.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
export const git = (args: string[], cwd = root) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });

export function fixtureGuidance(scenario: Scenario) {
  const general = NodeFS.readFileSync(NodePath.join(root, "AGENTS.md"), "utf8");
  const notes = projectNotes(scenario);
  // Put the watch recipe within Codex's project instruction byte limit.
  return notes
    ? `## This project

${notes}

${general}`
    : general;
}

const wrapperScript = "scripts/lastcode-run.ts";
const waitInstructionDeclaration =
  /^(?:export )?const WAIT_INSTRUCTION\s*=\s*("(?:[^"\\]|\\.)*");/mu;

export function wrapperWaitInstruction(): string {
  const literal = NodeFS.readFileSync(NodePath.join(root, wrapperScript), "utf8").match(
    waitInstructionDeclaration,
  )?.[1];
  if (literal === undefined)
    throw new Error(`${wrapperScript}: expected WAIT_INSTRUCTION to be a string literal.`);
  return JSON.parse(literal) as string;
}

function shellArg(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function makeProject(workspace: string, scenario: Scenario, seconds: number) {
  NodeFS.mkdirSync(workspace);
  const scripts = NodePath.join(workspace, "scripts");
  const shared = NodePath.join(workspace, "packages/shared/src");
  NodeFS.mkdirSync(NodePath.join(scripts, "lib"), { recursive: true });
  NodeFS.mkdirSync(shared, { recursive: true });
  NodeFS.copyFileSync(NodePath.join(root, wrapperScript), NodePath.join(workspace, wrapperScript));
  NodeFS.copyFileSync(
    NodePath.join(root, "scripts/lib/lastcode-action-kit.ts"),
    NodePath.join(scripts, "lib/lastcode-action-kit.ts"),
  );
  NodeFS.copyFileSync(
    NodePath.join(root, "packages/shared/src/lastcodeWrappedCommands.ts"),
    NodePath.join(shared, "lastcodeWrappedCommands.ts"),
  );
  NodeFS.copyFileSync(
    NodePath.join(import.meta.dirname, "fixture-script.ts"),
    NodePath.join(scripts, "fixture.ts"),
  );
  NodeFS.copyFileSync(NodePath.join(root, "CLAUDE.md"), NodePath.join(workspace, "CLAUDE.md"));
  NodeFS.writeFileSync(
    NodePath.join(scripts, "lc-run"),
    `#!/bin/sh\nexec ${shellArg(process.execPath)} "$(dirname "$0")/lastcode-run.ts" "$@"\n`,
  );
  NodeFS.chmodSync(NodePath.join(scripts, "lc-run"), 0o755);
  NodeFS.writeFileSync(NodePath.join(workspace, "AGENTS.md"), fixtureGuidance(scenario));

  const config: FixtureConfig = {
    workspace,
    script: scenario.script,
    args: scenario.args ?? [],
    seconds,
    exitCode: scenario.exitCode,
    stages: scenario.stages ?? 1,
  };
  const scriptFiles = new Set([scenario.script]);
  if (scenario.wrapper[0] === "ci") scriptFiles.add("prepare-dependencies.ts");
  if (scenario.stages !== undefined) scriptFiles.add("ack.ts");
  for (const file of scriptFiles) {
    NodeFS.writeFileSync(
      NodePath.join(scripts, file),
      [
        'import { runFixture } from "./fixture.ts";',
        'import { lastCodeAction } from "./lib/lastcode-action-kit.ts";',
        `const config = ${JSON.stringify(config)};`,
        "const result = await runFixture(config);",
        "if (result !== undefined) {",
        "  lastCodeAction.result(result);",
        "  process.exitCode = config.exitCode;",
        "}",
        "",
      ].join("\n"),
    );
  }
  NodeFS.writeFileSync(
    NodePath.join(workspace, "package.json"),
    '{"private":true,"type":"module"}\n',
  );
  NodeFS.writeFileSync(NodePath.join(workspace, ".gitignore"), "/work.jsonl\n/artifacts/\n");
  git(["init", "--initial-branch=main", "--template="], workspace);
  git(["add", "."], workspace);
  git(
    [
      "-c",
      "user.name=Wait Eval",
      "-c",
      "user.email=wait-eval@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-m",
      "Create fixture",
    ],
    workspace,
  );
}
