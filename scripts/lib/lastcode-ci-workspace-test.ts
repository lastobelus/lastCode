export const CHECKPOINT_TEST_TIMEOUT_FLOOR_MS = 10 * 60_000;

export function fullCiWorkspaceTestArgs(workspace: string): string[] {
  return [
    "run",
    "--filter",
    workspace,
    "--fail-if-no-match",
    // Run the tests with native host tools, without Vite+ cache tracing.
    "--no-cache",
    "--concurrency-limit",
    "1",
    "test",
    "--maxWorkers=2",
    "--maxConcurrency=1",
  ];
}

export const isolatedCiGitConfig = [
  "[user]",
  "\tname = LastCode Local CI",
  "\temail = local-ci@lastcode.invalid",
  "[init]",
  "\tdefaultBranch = main",
  "",
].join("\n");
