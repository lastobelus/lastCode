export function lastcodeCachedTestGitHubEnv(files: ReadonlyArray<string>) {
  // This benchmark's deadline depends on GITHUB_ACTIONS. Other tests use it for reporting.
  return files.includes("packages/client-runtime/benchmarks/routingAndFailover.test.ts")
    ? { env: ["GITHUB_ACTIONS"], untrackedEnv: ["GITHUB_STEP_SUMMARY"] }
    : { untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"] };
}
