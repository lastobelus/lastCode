# Background waits

This harness tests `./scripts/lc-run` on synthetic workloads in real LastCode threads. It also compares saved results from the [Project Action rollout](https://github.com/lastobelus/lastCode/issues/824).

## Offline checks

Run from the repository root with the pinned Node version and prepared dependencies.

```sh
vp test run --project root evals/background-wait/run.test.ts
node evals/background-wait/run.ts --dry-run --model gpt-6-luna
```

The dry run prints the six fixture prompts, durations and wrapper wait instruction. It needs no server or provider login.

## Run samples in LastCode

Use a build with the wrapper and native background-wait support. Enable `lastcodeBackgroundWaitEnabled` in an isolated environment. Use a configured Codex or Claude Code subscription and record the exact build, model, effort and duration scale for each sample. See [choose the evidence](../README.md#choose-the-evidence).

1. Create a fixture outside the isolated server's existing data directory and the source checkout. Choose `case_id` from the table. The fixture maker does not open the database.

   ```sh
   node evals/background-wait/make-fixture.ts \
     --server-home "$server_home" --workspace "$fixtures_root/$sample_name" \
     --case "$case_id" --model "$model"
   ```

2. Register the fixture as a temporary LastCode project and start a fresh thread with the returned prompt. The `quick-ci` sample needs `delegate_task` and local worktree isolation. For Codex, configure its effective home at `codex-home` inside `server_home` so the grader can locate the rollout.
3. Keep the fixture, thread and project IDs, worktrees and provider traces until grading. Write the results outside the isolated server's home.

   ```sh
   node evals/background-wait/grade-sample.ts \
     --server-home "$server_home" --thread-id "$thread_id" --project-id "$project_id" \
     --workspace "$fixtures_root/$sample_name" --fixtures-root "$fixtures_root" \
     --worktrees-root "$worktrees_root" --case "$case_id" \
     --provider "$provider" --model "$model" --results "$results_file"
   ```

Pass matching `--effort` and `--duration-scale` to the fixture maker and grader when using nondefault values. When the grader reads an active thread, it waits for 12 seconds of quiescence. It checks for retained holds or delivered wakes, counts polls after the wait instruction and records redundant wait calls separately.

## Cases

| Case ID              |                    Script duration | Evidence to check                                                                     |
| -------------------- | ---------------------------------: | ------------------------------------------------------------------------------------- |
| `prepare`            |                          8 seconds | Fast-path result ID and exit code                                                     |
| `prepare-checkpoint` |                         45 seconds | Requested upstream SHA and result                                                     |
| `quick-ci`           |                         65 seconds | One owned worker in an isolated checkout, its returned result and exit 3              |
| `wait-checkpoint`    |                        120 seconds | Result from waiting on the active service fixture                                     |
| `package`            |                         55 seconds | Exact tag, result ID, exit code and artifact                                          |
| `standing-watch`     | 45 seconds per stage, three stages | Two batches acknowledged in order, relaunches after each and the drained-queue result |

## Historical Action comparison

Use `compare.ts` with saved results from the original Action rollout, supplying the Action arm first and the wrapper arm second.

```sh
node evals/background-wait/compare.ts "$a_results" "$b_results"
```

Match provider, model, effort, duration scale and catalog evidence protocol. If the baseline came from another source revision, supply its recorded commit with `--baseline-head`. The original gate uses 20 complete samples per arm for each case. It checks catalog evidence where the sampling protocol recorded it, requires the wrapper to succeed in a majority of each case and at least as often as the Action, and requires zero polls and lower mean raw tokens across the six cases.

To grade retained raw traces from the rollout, use the same grading command with `--historical --arm a` for the Action or `--historical --arm b` for the wrapper. This requires the preserved isolated database, fixture and worktree paths, and provider traces. For arm A it uses historical Action run and delivery records. The grader records measured usage, and uses the recorded Claude tool catalog when present. New grades leave the standing-context estimate empty because an old prompt and its tool schemas cannot be reconstructed from the current build. Saved results retain any previously recorded estimates and Codex catalog probes.

New Action fixture generation, shell-launched samples and standalone Action catalog probes were retired. A repeat of the original live comparison requires a historical checkout and matching LastCode build that still support agent Action launches. Use that checkout's fixtures and launch the samples in temporary LastCode projects on the configured subscription.
