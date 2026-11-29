# Background waits versus Project Actions

This harness measures how real LastCode threads wait for the same synthetic workloads with saved Project Actions or `./scripts/lc-run`. It provides fixtures, a grader and a comparison for the [background-wait rollout](https://github.com/lastobelus/lastCode/issues/824).

## Pick a fixture

| Arm | Project guidance                                                                                                              | Server setting for a paired comparison                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A   | Frozen Action-era project guidance from `4e02407324ab0471e4cf93422772c8e7cf4fc4fb`, plus the case's saved Action instructions | `lastcodeBackgroundWaitEnabled: false` in an isolated eval environment |
| B   | The checkout's current `AGENTS.md`, plus any case-specific wrapper instructions                                               | `lastcodeBackgroundWaitEnabled: true`                                  |

The setting defaults to on. It hides agent-facing Action launch tools in new provider sessions and leaves Action inspection and recovery available. The fixture arm selects the project guidance independently of the setting. Create an arm A fixture on a build with the setting on to check how an old checkout behaves when its instructions still mention Actions. Grade that check by reading the transcript against the expected wrapper behavior. The paired grader expects an Action in arm A, so keep these results out of the A/B comparison.

Both arms use an empty synthetic Git project with the shipped wrapper and dependency-free stand-ins for its workloads.

## Offline checks

Prepare repository dependencies and use the pinned Node version. Run from the repository root.

```sh
vp test run --project root evals/background-wait/run.test.ts

node evals/background-wait/run.ts --dry-run \
  --base-dir /tmp/background-wait-dry-run --arm b --model gpt-6-luna --out preview
```

The dry run prints case prompts, workload durations and a standing context estimate. It needs no running server, provider login or existing base directory. Use `--arm a` to preview the other fixture. This estimate assumes the setting for the selected arm in the table.

## Run authorized samples in LastCode

Use a coordinator agent to start each sample as a fresh LastCode thread in a temporary project, on the selected build and configured provider subscription. See [Choose the evidence](../README.md#choose-the-evidence). Use the same fixture revision, provider, model, effort and duration scale for both arms. Keep the source checkout, fixtures, server data and outputs separate.

For external Codex grading, configure the isolated provider instance’s effective home as the `codex-home` directory inside `server_home`. The grader accepts Codex rollouts only within that directory.

1. Set `server_home` to the isolated eval server's existing data directory, and `fixtures_root` to an existing directory outside the server data and source checkout. The fixture maker only needs the directory to exist. It does not open the database.
2. Set `arm`, `case_id`, `model` and a unique `sample_name`. Generate the fixture in a new directory.

   ```sh
   node evals/background-wait/make-fixture.ts \
     --server-home "$server_home" --workspace "$fixtures_root/$sample_name" \
     --arm "$arm" --case "$case_id" --model "$model"
   ```

3. Register the returned workspace as a temporary LastCode project and save the returned Action with agent resume enabled. Start a fresh thread there with the returned prompt. The `quick-ci` prompt asks that sample thread to delegate its own isolated worker.
4. Retain the thread and project IDs, fixture workspace, worktrees and provider traces through grading. Set `worktrees_root` to the eval environment's worktree directory and `results_file` to a file outside the server home, one per arm, provider, model and effort. Set `provider` to `claudeAgent` or `codex`.

   ```sh
   node evals/background-wait/grade-sample.ts \
     --server-home "$server_home" --thread-id "$thread_id" --project-id "$project_id" \
     --workspace "$fixtures_root/$sample_name" --fixtures-root "$fixtures_root" \
     --worktrees-root "$worktrees_root" --arm "$arm" --case "$case_id" \
     --provider "$provider" --model "$model" --results "$results_file" --timeout-seconds 900
   ```

Pass matching `--effort` and `--duration-scale` to the fixture maker and grader when selecting nondefault values. The grader reads the isolated database and provider logs, waits for 12 seconds of quiescence, and appends each thread once. It uses observed holds and retained evidence of Action or wrapper result delivery. If a required hold has no evidence, inspect the transcript alongside the grade.

## Cases

| Case ID              |                    Script duration | Evidence to check                                                                     |
| -------------------- | ---------------------------------: | ------------------------------------------------------------------------------------- |
| `prepare`            |                          8 seconds | Fast-path result ID and exit code                                                     |
| `prepare-checkpoint` |                         45 seconds | Requested upstream SHA and result                                                     |
| `quick-ci`           |                         65 seconds | One owned worker in an isolated checkout, its returned result and exit 3              |
| `wait-checkpoint`    |                        120 seconds | Result from waiting on the active service fixture                                     |
| `package`            |                         55 seconds | Exact tag, result ID, exit code and artifact                                          |
| `standing-watch`     | 45 seconds per stage, three stages | Two batches acknowledged in order, relaunches after each and the drained-queue result |

The Action baseline measures child-owned Actions. The results do not measure the cost of relaying an Action through the parent. The wrapper grader checks for result delivery, counts polls after the wait instruction, and reports redundant wait calls separately.

## Compare paired results

```sh
node evals/background-wait/compare.ts "$a_results" "$b_results"
```

Use results from the same sampling protocol. For a baseline from another source revision, pass `--baseline-head` with arm A's exact recorded commit and use results scored by the same rubric. The comparison reads the saved grades as written.

The gate needs 20 complete samples per arm for each case, with verified catalog evidence where required. Arm B needs a majority of correct samples and at least as many as arm A in every case, zero polls after the wrapper wait instruction, and lower mean raw tokens across the six cases. Missing traces, usage or required wait evidence make a comparison incomplete. The external Codex grader does not record a separate tool-catalog probe, so its results can support transcript inspection but cannot pass the paired gate by themselves.

Raw tokens are input plus output, with cached input reported as a subset. The report keeps the standing context estimate separate and projects the cost over configurable subsequent turns (`--subsequent-turns`, default 5). The estimate uses source size and cannot measure how much context a provider actually presents. A full comparison schedules 240 sample threads per model and effort, plus the Quick CI workers. Use the same concurrency in both arms and keep timing or prompt variations in separate results.
