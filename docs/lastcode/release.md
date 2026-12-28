# LastCode Local Release Workflow

LastCode uses optional local checks, required GitHub-hosted pull-request CI, and
ad-hoc macOS releases. The GitHub-hosted packaging path is manually dispatched
for an exact Intel checkpoint or revision; releases have no schedule.

Nightly source tracking is documented separately in
[Nightly Checkpoint Workflow](nightly-workflow.md).

## Worktree preparation

Worktrees created by LastCode initially contain source and linked environment files.
When tests, development, or a build need dependencies, run `./scripts/lc-run prepare`
in that checkout. It installs from the checkout's lockfile with its pinned pnpm.
Repeat preparation after dependency cleanup. `./scripts/lc-run ci --quick` and
`./scripts/lc-run ci --full` prepare dependencies before running CI.
Follow [the wrapper's wait instructions](../../AGENTS.md#dev-servers-and-test-data)
for all `lc-run` commands. If a tool still reports missing package files, diagnose
the affected installation before retrying or removing anything.

Automatic background waits are on by default. To opt out, set
`lastcodeBackgroundWaitEnabled` to `false` in the server state directory's
`settings.json`. The default location is `userdata/settings.json` under the
LastCode data directory. New provider sessions pick up the change. Codex and OpenCode v2 threads
that attach to a running shared session use that session's setting until it
closes. In either mode, follow the wrapper's wait instructions above.

## Pull Request CI

Ordinary branch pushes apply the Quick CI policy through `.vite-hooks/pre-push`:

```bash
pnpm lastcode:ci:quick
```

Quick CI catches problems locally when that reduces turnaround time. GitHub CI
remains required for merging. When local checks run, Quick CI checks the
exact branch diff for whitespace errors and checks formatting and lint on changed
files. Typechecks cover changed workspaces and their consumers, including shared
source and TypeScript configuration relationships. Documentation and inert asset
changes do not start typecheckers. Workspace metadata, toolchain/configuration
changes, or uncertain ownership retain the complete workspace gate. The
implementing agent runs focused tests for changed behavior;
GitHub CI retains comprehensive tests,
Electron setup, builds, Rust, native analysis, and release smoke coverage.

Automatic mode, the default, starts local checks immediately when the shared
machine budget has capacity. Otherwise it defers to GitHub without queuing.
Always local waits for capacity; GitHub only skips local checks. Set the mode in
Settings → LastCode → Local CI, or use `pnpm lastcode:ci:quick -- --require-local`
for an explicitly local run. Full CI always runs locally and waits for capacity.

Agents can run `./scripts/lc-run ci --quick` from the clean checkout before a push.
A local pass records the exact head and the selected workstream base ref and
commit: `upstream/main` for upstream `fix/*` and `feat/*` branches, or
`origin/lastcode/main` for LastCode branches. The pre-push hook consumes that
receipt without rerunning validation. Explicit Quick CI runs reuse the same
receipt, including when another run finishes that validation while they queue
in Always local mode. A deferral reports `validation: github-only` for the exact
head and base without recording a passing receipt. Do not recreate deferred
checks with direct parallel workspace typechecks.

Local CI shares a resource budget across worktrees and independent clones on the
same machine. Explicit local runs wait in their terminal and
can be cancelled. Settings → LastCode → Local CI controls each environment's run
limit, package concurrency, native TypeScript compiler CPU limit, and background priority;
mobile exposes the same controls in Maintenance. Defaults allow one CI run and
one package check at a time, cap native TypeScript compiler CPU parallelism at two, and use
lower CPU priority. A running check keeps its launch settings; changes apply to
new runs. The strictest limit among active runs applies while environments with
different settings share the machine. Cancelled runs keep their capacity until
their owned subprocesses have stopped.

LastCode setup reconciles non-setup Actions from `t3.json` through the
event-sourced project command path. The checkpoint supervisor repeats the
reconciliation after every successful primary `lastcode/main` refresh, including
an already-current refresh. A separately managed checkout can opt into the same
behavior; after a checkout update, it refreshes dependencies before invoking
the checked-in reconciliation code. Ownership state is keyed by workspace so
multiple managed checkouts can share one T3 home. Each reconciled declaration
has an explicit stable `id`, so renaming
its command entrypoint does not change ownership. Exact legacy imports are
adopted without changing their saved Action IDs, so
keybindings survive. Managed name, command, icon,
and preview changes propagate only while the saved Action still matches its last
managed specification; a locally diverged or removed declaration is retained
and reported instead of being overwritten or deleted.

Quick CI leaves the push to the agent. A changed head, changed base tracking ref,
or dirty worktree makes the receipt unusable. Without a matching receipt, ordinary command-line pushes
follow the selected mode synchronously: run locally, defer when capacity is
busy, or skip local checks. Only a local pass records a receipt for transport
retries of the same commit. Keep the pre-push hook enabled in every mode.

The checkpoint runner is the narrow exception: after a checkpoint or revision
candidate passes its dedicated smoke gate, its immutable tag and subsequent
`lastcode/main` promotion push with `--no-verify`. This avoids rerunning the
workspace suite from the automation checkout and prevents GitHub from closing an
idle SSH connection while the hook runs. Exact upstream `main` mirroring also
uses `--no-verify` because it pushes the unchanged upstream commit. Without a
smoke result or published tag, promotion retains the quick pre-push gate and
refuses to proceed unless the invoking checkout is the exact candidate commit
that hook will validate.

### Repository integrity guards

Local CI has three independent Git-safety boundaries:

1. The pre-push hook clears every repository-local environment variable listed
   by `git rev-parse --local-env-vars` before invoking the package runner. This
   prevents Git's hook-only `GIT_DIR`, `GIT_WORK_TREE`, index, object, shallow,
   and replacement-ref paths from leaking into nested commands.
2. Every child process started by the LastCode CI runner receives the same
   repository-local environment cleanup. Repository tests also receive a
   disposable global Git config, so fixture identities and defaults cannot be
   written into the shared repository config.
3. Before quick or full CI starts, the runner requires `core.bare=false` in the
   shared Git config and snapshots its repository-wide settings. It checks the
   value, protected settings, and common Git directory again on every exit,
   including failed CI runs. Any protected change fails the gate with the config
   path to inspect. Settings for existing branches stay protected. New
   branch keys, and removed keys after a branch is renamed or deleted, are allowed
   because other worktrees can legitimately change branch bookkeeping during CI.

These guards protect the primary checkout and every linked worktree, which all
share the same Git config. They specifically prevent temporary-repository tests
from reinitializing or reconfiguring the real repository when CI is launched by
a Git hook. They do not automatically repair an integrity failure: stop, inspect
the reported config and worktree state, and preserve evidence before changing
anything.

Workspace test tasks run one package at a time, with `--maxWorkers=2` and
`--maxConcurrency=1`. The `apps/server` Vitest config also sets
`fileParallelism: false`, so server test files still run one at a time. This
takes longer than the task-runner defaults but avoids cross-suite state leaks
plus memory and CPU contention between the web, mobile, desktop, and server
suites on whichever CI node runs the gate.

PR waits use the native pull-request watch. Call
`watch_pull_request` with the PR URL, then run the one-shot
`pnpm --config.verify-deps-before-run=false lastcode:pr-gates [--pr PR_NUMBER]` check; when it reports `pending`, end
the turn. On each wake, run the check again. It reads the exact GitHub pull-request workflow run,
whose identity records the PR number, head, base, and synthetic merge commit
behind one stable aggregate `CI Gate`, together with exact-head Codex review
and unresolved review threads. A new head push invalidates earlier evidence.
Main advancing does not: the guarded merge rechecks the PR against the current
tip. Review waits end at a configurable quiet deadline, 45 minutes by
default: once the newest exact-head review request is older than the deadline,
the check reports `review-stalled` attention, even if Codex has reacted with
eyes. The timeout never counts as approval, permits a merge, or substitutes for
review. [LastCode PR](../../.agents/skills/lastcode-pr/SKILL.md#babysit-and-merge)
owns the handling. A CI run that never registers cannot wake the watch, so the
check reports `ci-not-registered` attention once review is no longer pending.

For sequential stacked PRs, `--pr` checks one PR independently of the current
checkout and rebuilds its parent chain live on every run. See
[Sequential Stack Babysitting](../../.agents/skills/_references/stacked-pr-babysit.md)
for which member to watch and ordered squash/restack requirements. Passing against a
parent branch is stack validation; the final merge guard still requires current
`lastcode/main` and fresh evidence.

Open feature PRs do not pause checkpoints. When a checkpoint advances their
base, update the feature branch to incorporate the new `lastcode/main`, push,
and obtain fresh validation before merging. Rerunning CI from an old base does
not validate the new one.

This applies to authorized repair PRs opened during checkpoint or build recovery,
without a separate request to babysit. Handle existing findings first, then
use the check and watch above. Do not poll GitHub or run a separate watcher.

Checkpoint review keeps `gpt-6.1-sol` at high effort as its default. A small
pilot supported that choice, but its limited evidence does not show either model
is better in general. Add `gpt-6.1-terra` at xhigh effort selectively, as an
independent second opinion on publication or validation safety. It is not
required on every review and never replaces the required exact-head GitHub Codex
review. The selected model and effort must be available in the capability
catalog; [External Review Mechanics](../../.agents/skills/_references/external-review-mechanics.md)
covers how to check that and run the review.

Merge the current ready PR with:

```bash
pnpm --config.verify-deps-before-run=false lastcode:merge
```

The gate check and the merge need only Node, `git` and `gh`, so they run in a
checkout without `node_modules`. The flag stops pnpm installing dependencies
before the script.

The merge wrapper refuses dirty worktrees, missing or stale exact GitHub CI,
exact-head Codex review that is missing or pending, unresolved review threads,
draft or non-clean PRs, and PRs that do not target `lastcode/main`. A PR behind
main may merge; the wrapper refuses it only when it conflicts with the current
tip, fails carry compilation against it, or was tested against a base that a
checkpoint rewrote. The wrapper and checkpoint publisher share a short exclusive
Git ref lock on the remote. After acquiring it, the wrapper checks the exact PR
head, unchanged base, CI result, and review readiness again, then squash-merges
with the exact-head guard and prints the merge commit whose main CI the lander
confirms. The lock protects only the final main write, not preparation or CI waits.
Ordinary merges request no checkpoint; `--skip-checkpoint` explicitly selects
that default. Use `--checkpoint` only with separate user authorization for an
extra service run. Permission to merge or a request for a dependent feature is
not that authorization. The opt-in skips hosts without the optional service and
never interrupts an active run. Failure to request the service does not undo the
completed GitHub merge. Service admission still owns schedule and batch spacing.

## Checkpoint CI

### Tracking imported upstream PRs

Publishing runs read [upstream import pins](../../scripts/lastcode-upstream-imports.json)
from the run's downstream source commit. For each entry, the checkpoint
compares the current GitHub PR head and state with the pin. It comments on the
tracking issue when the head changes or the PR closes or merges, and skips
duplicate observations. Update the pin when re-porting the import and remove
the entry when convergence is resolved. The checkpoint runner's `gh` session
needs permission to comment on the tracking issue. GitHub errors appear in the
checkpoint log and publication can still proceed.

### Waiting for the checkpoint service

The checkpoint supervisor configuration accepts an optional `postPublishCommand`
argv array. It runs directly from the automation checkout after each new
checkpoint or revision tag reaches the push remote. The command receives the
full tag name in `LASTCODE_CHECKPOINT_TAG` and its full commit SHA in
`LASTCODE_CHECKPOINT_SHA`.

A nonzero exit fails the run during `post-publish` and leaves the published tag
in place. The next publishing run verifies that exact tag and commit on the
remote and retries the command before proceeding. Commands must tolerate
repeating the same tag and commit. Local update selection and checkpoint status
hold that version back until the command succeeds.

After an authorized service run has started, run `./scripts/lc-run wait-checkpoint`
to observe its completion. Follow the wrapper's wait instructions.
If the maintenance checkout predates `lc-run`, use the wrapper from the current
primary LastCode checkout and keep the maintenance checkout as your shell's
working directory. Use the wrapper's literal absolute path so LastCode can
recognize the command and register its wake.

The command observes the active local macOS checkpoint service. It does not start
a checkpoint, rebuild, recover, install, or restart anything. It captures the
active process and launch count, waits for it to finish, and reports the terminal
state whose recorded launchd PID matches that process (the scheduler for daily
runs, or the supervisor for interval runs). Reinstall the managed service when
updating this observer so its state producer records that identity; older state
without it is rejected. A result written while
the supervisor is still delivering notifications is accepted after exit. The
installed supervisor must include this PID field. A missing active run,
unavailable service, replaced run, missing matching
result, or one-hour timeout requires attention; an old success is not proof of
the requested checkpoint. Cancelling the command leaves the service running.
After it returns, inspect the result and use `lastcode-checkpoints --verbose` once
for the concrete next recovery or verification step.

### Resuming a repaired checkpoint

When the checkpoint failure record links a conflict dossier, read it before you resolve a retained carry conflict.

When a conflict or failing test touches keyboard scrolling (`lastcodeScrollKeys`, `timelineViewport.ts`, workspace focus, or the composer's arrow and page keys), read [Keyboard scrolling](keyboard-scrolling.md) first. It defines the behaviour to keep and when to stop and report a clash with upstream.

Preserve the retained worktree, including resolutions and subsequent repairs.
The checkpoint command enables rerere in repository configuration for
historical, non-carry rebases; carry replay overrides it on its own rebase
commands only. Continue a carry replay manually with
`node <automation>/scripts/lastcode-carry-replay.ts --continue <worktree>`.
When a replay or incorporation conflict is in a derived field, take either side
of that field to clear the markers and continue; all of them are regenerated after the replay.
The derived files are `pnpm-lock.yaml`,
`apps/server/src/provider/agentContextBudget.json`, and the instruction text in
`apps/server/testkit/fixtures/*/muse_transcript.ndjson`.
Regeneration rewrites only those fixtures' instruction fields from the tree's
runtime instructions. Resolve conflicts in their recorded behavior normally.

Clean nightly carry checkpoints refresh the agent-context snapshot after replay.
When replay needs a repair, the regeneration command below refreshes it.
LastCode PR CI measures the proposed merge against its exact base and reports the
byte change for each value. Growth in any value requires a maintainer to add
`agent-context-increase` to the PR. Leave snapshot updates to checkpoint regeneration.

The retained recovery worktree is the only checkout that receives committed
repairs. Incorporate downstream merges from the LastCode main commit the
service will use before preparing and gating the completed replay. This also
brings the current preflight command into a retained replay that began before
the command was updated.

Record the exact pre-replay head (`<pre-replay-head>`), the replay's upstream
commit (`<replay-upstream-head>`, the `onto` in the retained replay plan), and
the repository-relative conflicted paths from every replay group, plus any other
repaired paths. Keep the newline-delimited path list outside the checkout or in
an ignored path. After replay completes, use this order:

**Step 0, only if you continued a carry replay manually:** before appending any
repair commits, select the clean six-group head with the selection command below.
This records the completed replay plan so the final selection can fold repairs
into their owning groups. This selection is bookkeeping: never request `run-now`
after it. Only step 3's final selection leads to `run-now`.

**Before step 1, after the replay and every incorporated downstream merge:** in
the retained worktree, regenerate the derived files with this command, and
commit any changes with `Carry-Group: incubator` so they replay after every group's inputs:

```bash
./scripts/lc-run prepare-checkpoint --upstream <replay-upstream-head>
```

If the retained checkout predates `lc-run`, use the current primary LastCode
checkout's wrapper by its literal absolute path. Keep the retained checkout as
your shell's working directory and pass the same full upstream SHA.

1. Run the gate and client QA in one separate checkout, always; the service
   validates the retained recovery worktree, so neither runs there. Create the
   separate checkout at the completed retained HEAD before preparing dependencies
   once with `./scripts/lc-run prepare`,
   and prepare again only if a repair changes dependency manifests or the lockfile.
   Name it `lastcode-checkpoint-<build>-qa`. After each successful service run, the
   supervisor force-removes such worktrees whose HEAD commit is more than seven days
   old, so nothing in one outlives that week; `git worktree lock` keeps one.
2. Before every gate run, refresh the separate checkout to the retained recovery
   worktree's current HEAD (`<retained-head>`), then run the focused gate there:

   ```bash
   git checkout --detach <retained-head>
   vp run check:changed --checkpoint-recovery-files <conflicted-and-repaired-paths-file> \
     --baseline <pre-replay-head> --onto <replay-upstream-head> \
     --checkpoint-service-node <absolute-supervisor-node> \
     --checkpoint-ci-source <full-current-main-commit> \
     --checkpoint-installable-tag <planned-checkpoint-or-revision-tag>
   ```

   Run this on the service host. Use the Node executable that actually runs the
   checkpoint supervisor, following any launcher wrappers in the installed job.
   Pin the LastCode main commit the service will fetch, the same commit you will
   pass to `--recovery-source`. If main advances before the retry, rerun the
   gate with the updated commit.
   The service source must include the migration preflight. If only the replay
   predates it, run `./scripts/lc-run prepare` in the tooling checkout as well.
   Then, from the gate checkout, replace `vp run check:changed` with
   `node <tooling-checkout>/scripts/check-changed.ts`.

   Pass the full installable tag the service will publish, including the
   `lastcode/checkpoint/` or `lastcode/revision/` prefix. Preflight checks that
   the tag names the pinned upstream nightly and uses the pinned tooling's
   publication validator to check migration history and run migration tests
   in the prepared gate checkout. A migration failure stops the gate there.
   The gate then runs repository-wide format, lint, type and unused-code checks.
   It also checks Astro when marketing is affected and
   runs tests beside the conflicted or repaired files. It adds tests that changed on either side and
   either changed on both sides or sit beside source files that did. The two
   diffs from the common upstream ancestor to the pinned heads identify those
   changes even when the replay merged cleanly. It also runs web browser tests
   added or changed upstream in that range and still present in the repaired
   tree. The gate adds up to 80 server test files that differ from upstream and
   directly import server code changed since the pre-replay head. It gives
   priority to changed modules with fewer test importers so shared wiring changes
   do not crowd out narrower tests. The focused run always includes the SSH
   device script tests and focused cases that find Node for CLI fixtures and
   exercise native file tools during worktree suspension.
   The scripts, shared and release-check tests use the supervisor's restricted
   environment and the Full CI tooling revision's Node pin. The scripts and
   shared files run through Full CI's uncached workspace tasks with file filters.
   Other suites use the focused launcher from the operator's shell to keep the
   recovery run short. Full CI's
   process guard fails the gate if a launcher leaves child processes running.
   The preflight reruns tests each time so a previous pass cannot hide changes
   to tools installed on the host.
   Recovery steps have a 40-minute default timeout so a larger test selection
   can finish and report its failures.
   If `packages/contracts/src/orchestrationV2.ts` differs from the pre-replay
   head, it also runs the server's MCP activity tests, which build their own
   thread projections. A clean upstream replay can change what those fixtures
   need even when neither file appears in the recovery list.
   It requires a clean, completed replay and both `--baseline` and `--onto`, which
   prove legitimate deletions: a listed path absent from HEAD passes only if it
   exists in the `<pre-replay-head>` or `<replay-upstream-head>` tree, so deleting
   a file the new upstream nightly introduced also passes. Tests that survive
   beside a deleted file still run. Fix concrete failures by committing in the
   retained worktree and updating the path list. If a repair changes dependency
   manifests, patches, pnpm settings, measured agent context, or runtime
   instructions (`packages/provider-core/src/server/runtimeInstructions.ts`), rerun the
   regeneration command above and commit its changes with `Carry-Group: incubator`.
   Then refresh the separate checkout and rerun the gate.
   Broader checks remain in the service's unchanged Full CI; this preflight
   does not create a Full CI stamp or a PR Quick CI receipt.

3. Record the passing gate checkout's HEAD as `<gated-head>`. If repairs moved
   the retained HEAD since that run, refresh the separate checkout and rerun the
   gate first. Then run the final selection and the tree comparison below, and
   request `run-now` only after the comparison succeeds. Selection recompiles the
   carry groups and already verifies that the tree is preserved, so it may record
   a different commit with the same tree: compare trees, not commits. Use the full
   head the selection prints as `<selected-head>`, not the commit you passed in.
   Aim to start Full CI within about five minutes of replay completion; measure
   preparation and the gate if it takes longer.
4. Run the required integrated client QA alongside Full CI, as
   [Verifying](../../AGENTS.md#verifying) describes. Additional investigation and broader focused
   checks also belong alongside Full CI. A successful CI result does not prove
   client QA passed. If either finds a defect, follow the repair procedure below.

In carry mode, append the incorporated PR's partitioned source commits and any
repair commits to the retained head. Each appended commit must name its owning
`Carry-Group`; do not append an unpartitioned merge or squash. Explicit selection
recompacts those commits into the six groups and checks that the repaired tree
is unchanged. Ordinary retries cannot refresh a completed carry plan.

```bash
pnpm lastcode:checkpoint -- --select-recovery <full-repaired-head> --recovery-source <full-current-main-commit>
```

For either selection, `<full-repaired-head>` is the retained worktree's current
HEAD. If selection rewrites it, that HEAD becomes the printed `<selected-head>`;
use it for a retry after gating the selected tree.

Its normal output names the selected full head in the `Selected repaired ... at ...`
line; use that value as `<selected-head>`. After the final selection, compare its
tree with `<gated-head>` before starting the service:

```bash
if gated_tree=$(git rev-parse '<gated-head>^{tree}') &&
   selected_tree=$(git rev-parse '<selected-head>^{tree}') &&
   test "$selected_tree" = "$gated_tree"; then
  pnpm lastcode:checkpoint:service run-now
else
  echo "Stop: refresh the gate checkout to the selected head and gate it before run-now."
  false
fi
```

If the trees differ or Git cannot resolve either one, stop before `run-now`.
Refresh the gate checkout to `<selected-head>`, rerun the gate there, then repeat
the final selection and tree comparison. A different commit with the same tree
needs no new gate run.

`--recovery-source` is the operator's assertion that the repaired tree includes
that exact LastCode main revision. Inspect the replay and subsequent commits
before making it; upstream ancestry alone cannot prove this after a rebase.
Selection requires a clean, completed `sync/nightly/<nightly>` worktree and is
bound to its head, nightly, and current source. The service skips only that
nightly's rebase and runs Full CI against the unpublished candidate before
publication. Repair revisions use the same complete validation. Every
checkpoint first installs dependencies and checks fork invariants, including
`git diff --check`; a failure there aborts with retained recovery and no Full CI
diagnostic pass. Selected recoveries and repair revisions then go straight to
Full CI, which includes `vp check`. Ordinary checkpoints run the
[smoke gate](nightly-workflow.md#checkpointing) instead; if any smoke check
fails, the service still runs Full CI on the candidate so independent failures
appear in the same recovery, then refuses to publish. Interrupted execution
remains fatal.
The service publishes the immutable tag and source ref, then promotes main with a
lease against the selected source commit. Open PRs do not block publication or promotion. Merges made after
selection or during validation do not invalidate it: the tag still publishes,
promotion waits, and the exact selection and recovery worktree remain retained.
A retry recognizes the published tag and retries only its promotion; it does not
create a successor or clear unfinished promotion. Inspect current main and the
repair before explicitly selecting an incorporated repair or releasing the
selection. Failure to acquire the promotion lock still fails the run after tag
publication and requires inspection before retrying. The published tag remains
available for an independently authorized build. Selected recovery cannot disable
validation or be automatically superseded. A changed head,
or a main that no longer descends from the selected source, requires inspection
and selection again. Failed validation retains the worktree and selection.

Once concurrent QA and other useful work are finished, run
`./scripts/lc-run wait-checkpoint` if the service run is still active. After
publication, run `./scripts/lc-run package --tag <exact-installable-tag>` for the new
tag. Installation and restart require separate authorization.
Selected recovery processes only its selected nightly. Later nightlies belong
to a separately admitted run after the selected repair is reconciled.
If publication succeeded but cleanup was interrupted, a retry recognizes the
matching immutable tag represented on main and finishes cleanup without
republishing.

#### Repairing a defect found during concurrent QA or checks

`run-now` requests another pass without interrupting the current one. Selection
shares the checkpoint operation lock, so a running pass cannot be superseded by
selecting a different head. If QA or another check finds a defect, let the active
pass finish untouched and wait on it with `./scripts/lc-run wait-checkpoint`. Its
retained checkout stays unedited while it validates. What happens next depends on the result:

- **Failed without publishing:** fix and commit the defect in the retained worktree
  with its owning `Carry-Group`, and update the path list. If step 2's
  regeneration rule applies to the repair, regenerate and commit with `Carry-Group: incubator`.
  Then refresh the gate/QA checkout to the new retained HEAD, prepare
  dependencies again only if the repair changed manifests or the lockfile, and
  rerun the focused gate. Then select the repaired head and request another
  service pass.
- **Published:** leave the immutable tag intact and fix the defect through
  [Publishing a revision while newer nightlies are on hold](#publishing-a-revision-while-newer-nightlies-are-on-hold).
  A successful promotion releases the recovery selection and worktree. If promotion
  is still pending, preserve the retained selection and finish that promotion first,
  as described above.

Keep the client QA result separate from service publication and final acceptance.

### Publishing a revision while newer nightlies are on hold

To include merged LastCode fixes without advancing upstream, explicitly name the
latest published checkpoint's upstream nightly:

```bash
pnpm lastcode:checkpoint -- --revision-only v0.0.34-nightly.20260825.1185 --push-tags --promote
```

This mode rejects an unpublished or older checkpoint base and a source that
already contains a newer upstream nightly. It keeps the normal validation and
publication guards, but uses a separate revision worktree and leaves any retained
nightly repair and recovery selection untouched. It does not change the schedule
or permanently block future nightlies. A retained selection may need to be
reconciled with the newly promoted source before it can later resume.

Pinned revision runs use `checkpoint-revision-runs.jsonl` in the automation
history directory so they do not replace the nightly recovery record. Retrying
after an interrupted publication cleans up only a clean revision worktree that
matches the published commit; changed repairs remain available for inspection.

After publication, pass the exact revision tag to `./scripts/lc-run package --tag <tag>`.
Publishing or building does not install or restart the app.

### Validating a checkpoint manually

A release build uses a different full-CI context because rebasing intentionally
rewrites ancestry. Check out the immutable checkpoint or revision and run:

```bash
pnpm run lastcode:ci -- --checkpoint lastcode/checkpoint/<upstream-nightly-tag>
```

The resulting stamp binds the exact LastCode commit, installable tag, upstream
tag, and upstream commit. A PR stamp cannot authorize a checkpoint build, and a
checkpoint stamp cannot authorize a PR merge.

Checkpoint recovery supplies an unpublished-candidate context automatically,
pinning the planned installable tag, candidate commit, upstream commit and
recorded source commit. It does not require the source to remain an ancestor
after replay. A successful pass produces the same exact-tag stamp that packaging
can reuse after publication; the builder still requires the actual installable
tag to resolve to the validated commit. Failed or incomplete candidates cannot
publish a passing stamp or proceed to publication.

Full CI collects independent failures in one pass, including separate test and
typecheck results for each workspace. Fix the complete candidate's failure list
as one checkpoint repair batch before opening successive repair PRs. Checks
that need a failed prerequisite are reported as blocked. When the only failures
are one or two workspace test commands that exit with code 1, Full CI on an
unpublished candidate retries only the failed test files in the same run.
Vitest must identify the failed files in every failed workspace. If a failure
has no complete file report, the original failure stands. Before reusing
passing results, Full CI checks the clean candidate and tooling checkouts and
the candidate's pinned refs. Every failed file must pass in its original
project on retry. A failed retry or blocked check prevents a passing stamp.
Cancellation and process-ownership failures stop the run.

For unpublished checkpoint candidates, Full CI gives Vitest tests and hooks at
least ten minutes, including those that specify a shorter deadline. The Full CI
watchdog fails a workspace test step after fifteen minutes without output or CPU
progress and records its last process sample in the validation report.

The command output links a retained JSON report and per-check output under the
repository's common Git directory, in `lastcode-ci-diagnostics/`. The report
records the candidate commit, validation-tool commit, runtime, commands and
each check's result. A retried check records the selected files, both attempts,
and their separate logs. After validation and publication handling, the service
tells its configured maintenance thread which files passed on retry. A notice without confirmed
delivery stays with the report for another service run, so it can arrive twice
if the first send went through. Each invocation keeps its own report and the
ten most recent inactive reports, preserving other runs whose owners are
still alive. Use that inventory to distinguish source failures from
host-specific failures.
Copy evidence needed for longer-term comparison before that retention window
expires. An interrupted report is incomplete evidence.

## Apple Silicon DMG builder

### Local builds

For an authorized local Apple Silicon build, pass the exact installable
checkpoint or revision tag to the wrapper in the requesting thread's worktree:

```bash
./scripts/lc-run package --tag lastcode/revision/v0.0.34-nightly.20260825.1185.3
```

If that worktree predates `lc-run`, use the current primary LastCode checkout's
wrapper by its literal absolute path. Keep the requesting worktree as your
shell's working directory and pass the same exact tag.

The command runs the existing local-update build helper, including its build lock,
checkpoint validation, full CI, and packaging. It reports the selected tag and
commit plus the artifact location, or a concrete failure requiring attention.
Installation and restart require separate authorization. The command starts a new
build, so inspect a failed or interrupted result before retrying.

### Direct builder

An Apple Silicon DMG builder builds the selected checkpoint or revision:

```bash
pnpm lastcode:build:mac:arm64 \
  --checkpoint lastcode/checkpoint/<upstream-nightly-tag>
```

The wrapper requires:

- a clean worktree;
- `HEAD` equal to the annotated checkpoint or revision target;
- a valid full checkpoint-CI stamp; and
- a new, non-overwriting output directory.

The app bundle is sealed with Electron Builder's ad-hoc identity, so the bundle
and its resources pass macOS code-signature verification without an Apple
Developer certificate. It is not notarized for public distribution.
The installer compares the installed and replacement code requirements. If they
differ, it resets the stale Screen Recording grant after the replacement passes
its launch check. The new app then prompts to grant LastCode access again.

Local builds omit the hosted update feed. The built-in updater remains disabled
until LastCode intentionally publishes compatible releases.

## Intel DMG build publication

The Intel build command attaches to or dispatches the manual
**LastCode Intel artifact** workflow for one exact
`lastcode/checkpoint/...` or `lastcode/revision/...` tag and its full advertised
commit. It rejects moving refs and tag/commit mismatches. The Intel job runs no
tests: it only builds and validates the certificate-free x64 artifact on
`macos-15-intel`. Intel consumers only install a version the Apple Silicon
checkpoint host has installed. That host requires full CI before installation:
in its package build for ordinary checkpoints, or before publication for repair
revisions and selected recoveries.

The agent chooses the target explicitly. First record and verify that exact remote
tag in the current worktree:

```bash
pnpm lastcode:intel-build select \
  --tag lastcode/revision/v0.0.34-nightly.20260825.1185.3
```

Then run `pnpm lastcode:intel-build run` on macOS. The actual x64 build runs on
GitHub's hosted Intel runner. The command follows the selected build's request token
and run ID, and returns to the thread on
success, workflow failure or cancellation, missing workflow configuration, or a
run-registration timeout. It reports both the workflow-run URL and immutable
release URL.

The request is marked before dispatch so an interrupted or ambiguous transport
result is never dispatched a second time. The command waits for the unique token
to appear and then records the matching run ID for later reattachment. If GitHub
never registers it, select the tag again to create a deliberate new request.

Selection attaches to an active exact-tag build when its workflow and checked-out
automation files match current `origin/lastcode/main` or its package build has
succeeded, saving its token and run ID without dispatching again. It cancels
outdated builds without a successful package for the selected or older tags,
preserving newer targets, current-workflow builds, and packages being published. Before dispatching
a replacement, the command waits for active same-tag runs to finish cancellation.

The command only builds and publishes. It never stages, installs, promotes,
restarts, or updates an Intel artifact-consumer node. Those remain separate
agent decisions.

Successful output is attached to the installable tag as a GitHub prerelease,
explicitly excluded from GitHub's latest-release selection. The release contains
the complete build-manifest asset set, `build-manifest.json`, and `SHA256SUMS`.
Before publishing, and again after downloading the published assets, automation
requires the manifest's x64/macOS architecture, exact tag and commit, byte
counts, checksums, and asset set to agree.

Repository **Settings → Releases → Immutable releases** must be enabled before
dispatch. Enabling and checking that setting is an explicit maintainer action
because GitHub's workflow token cannot read the administration-only endpoint;
the workflow never changes repository policy. Every reused or newly published
release must report itself immutable, so a release created before the repository
policy was enabled fails closed.

The Intel build job has read-only repository access. It transfers the validated
asset set to a fresh publication job, which revalidates the assets and tag before
receiving write access; target-controlled build steps never share that token.

A rerun for a complete matching release exits successfully before dependency
installation or packaging. An existing draft, non-prerelease, partial,
foreign, or mismatched asset set fails closed. Automation never clobbers or
deletes an exact-tag release. Recovery from a partial or conflicting publication
therefore requires a maintainer decision rather than silently changing an
immutable artifact.

The agent command still requires an explicit selection. The hosted Intel dispatcher
also runs when a checkpoint or revision tag is published, including publication
outside the daily schedule. It verifies the exact event tag's advertised commit
and builds that target even if a newer tag exists. The daily schedule continues
to select the newest installable tag. Both paths use the same exact tag, commit,
request-token dispatch, and release validation. Once triggered, hosted work
continues independently of the publishing machine. A complete matching Intel
release is validated and reused without rebuilding. Manual dispatcher runs can
also specify `installable_tag` and `installable_commit`; both are required
together and must match the published remote tag. Leaving both blank selects
the newest installable.

To request matching Intel work after every verified local package, including
cached artifact reuse, create `~/.lastcode/automation/intel-build-trigger.json`
with `{"schemaVersion":1,"enabled":true}`. The opt-in hook verifies the published
tag against the local artifact's commit and reuses an active exact-target
dispatcher or requests one hosted run. It never waits for Intel packaging,
installs, or restarts an app. Missing configuration or `enabled:false` disables
the hook. Dispatch failure leaves the local package built and is reported in
the build result's `intelTrigger` field and command output. Set `enabled:false`
or remove the configuration to stop requesting Intel work after local builds.
Installation remains a separate artifact-consumer decision.

### Intel artifact-consumer staging

An Intel artifact-consumer node can fetch the newest published immutable
prerelease without stopping LastCode:

```bash
pnpm lastcode:intel-stage stage
pnpm lastcode:intel-stage stage --maximum-version 1.2.3-nightly.20260821.7
pnpm lastcode:intel-stage stage --maximum-version-host version-source.example
pnpm lastcode:intel-stage status
```

The staging command accepts only exact checkpoint or revision releases newer
than the installed app. It resolves the tag through GitHub to a full commit,
downloads the exact release asset set, and checks the x64/macOS manifest,
release metadata, SHA-256, LastCode bundle ID and version, ad-hoc signature,
and x86_64 main executable. A fully checked newer candidate atomically becomes
the sole pending selection. A cross-process, kernel-released lock serializes
checks and supersession; a mismatch, competing invocation, or interrupted check
leaves the prior pending selection intact. Staging never closes admission, stops
the app, or starts installation.

`--maximum-version-host version-source.example` reads
`/Applications/LastCode.app` on a separately selected version-source node and
stages only releases at or below that installed nightly. A version source may
also be a GUI/controller or server node, but staging does not require that
topology. If SSH is unavailable or the remote version is not a LastCode
nightly, staging stops before changing the current pending selection.
The SSH read is non-interactive and requires key-based access; it never opens a
password prompt.

`--maximum-version <nightly>` supplies the ceiling directly and performs no SSH
read. It accepts a bare checkpoint or revision nightly version, such as
`1.2.3-nightly.20260821.7` or `1.2.3-nightly.20260821.7.2`. The explicit ceiling
and `--maximum-version-host` are mutually exclusive. A missing or invalid
ceiling fails before staging changes anything; lowering a valid ceiling clears
a pending candidate above it.

Stage results include `currentVersion`, `maximumVersion` (or `null` without a
ceiling), and `availableVersion` (or `null` without an eligible release).
When the ceiling is newer but there is neither a newer eligible release
nor a newer pending candidate, the status is `waiting-for-release` rather than
`up-to-date`.
An available intermediate update still returns `staged` or `pending`; its
version can be compared with `maximumVersion` to detect remaining lag.

### Deployment primitives

This repository provides narrow components that private or organization-owned
infrastructure can compose:

- `lastcode:intel-stage` validates and prepares a published Intel build without
  activating it;
- `lastcode:headless-service` runs the packaged server in a dedicated macOS x64
  environment;
- `lastcode:install` performs the guarded application swap and rollback; and
- `lastcode:managed-checkout` aligns an explicitly automation-owned checkout
  with a configured remote branch.

The public contracts use these independent roles:

- **GUI/controller node**: runs a LastCode client and may dispatch Project
  Actions;
- **server node**: runs the LastCode server, either from the desktop app or the
  packaged headless service;
- **Apple Silicon DMG builder** and **Intel DMG builder**: produce artifacts for
  one architecture;
- **artifact-consumer node**: stages or installs an architecture-compatible
  artifact;
- **version-source node**: advertises the maximum installed nightly another
  consumer may select;
- **checkpoint/release coordinator**: tracks upstream nightlies, publishes
  immutable tags, and promotes downstream revisions; and
- **automation-owned checkout node**: exposes a checkout that infrastructure is
  explicitly allowed to synchronize.

One node may perform several roles, or every role may run on a separate node.
The repository deliberately does not choose that topology, an update schedule,
service ordering, or concrete environment paths. Infrastructure code owns those
decisions, including when to pause work, how to select a version ceiling, when
to activate a staged app, and which checkout is reserved for automation.

The managed-checkout tool accepts an absolute JSON configuration:

```json
{
  "backupRefPrefix": "refs/example/managed-checkout-backups",
  "branch": "lastcode/main",
  "gitCommonDirectory": "/srv/example/repository.git",
  "projectActions": {
    "baseDir": "/srv/example/t3-home",
    "trustedActionIds": []
  },
  "remote": "origin",
  "remoteBranch": "lastcode/main",
  "worktree": "/srv/example/managed-checkout"
}
```

Run it with:

```bash
pnpm lastcode:managed-checkout sync --config /absolute/path/checkout.json
```

The tool verifies the configured repository identity, selected branch, clean
tracked and untracked state, inactive Git operation, initialized-submodule
changes, and collisions with ignored content. It fetches only the configured
remote branch, saves the old tip under the configured backup-ref prefix, and
moves the branch with compare-and-swap semantics before updating the tree. The
caller must give it exclusive ownership of the checkout for the duration of the
operation; Git cannot lock arbitrary concurrent filesystem writes. If the ref
moves but tree verification fails, the tool retains the target ref and reports
the backup ref for explicit recovery instead of pretending it rolled back.

The optional `projectActions` block is accepted only when the managed branch is
`lastcode/main`. After a successful refresh—including an already-current
refresh—the tool verifies the LastCode anchor and reconciles its checked-in
Actions into the selected T3 home. The configuration file is the explicit
environment-local management and trust boundary; deployment infrastructure
owns its concrete location and values.

On an Intel artifact-consumer node, state defaults to
`~/.lastcode/intel-updates`. `pending.json` is the narrow,
credential-free handoff contract for later drain and activation work. It names
the immutable tag and commit, expected version and DMG hash, and one candidate
directory. GitHub credentials remain owned by `gh` and are not written into
candidate metadata. `--home-dir`, `--repository`, `--current-version`, and
`--maximum-version-host` are available for isolated validation and recovery
work.

## Runtime Identity

LastCode can run alongside T3 Code and T3 Code Nightly because it owns separate
runtime resources:

| Resource         | LastCode                    | T3 Code                 |
| ---------------- | --------------------------- | ----------------------- |
| Product          | `LastCode`                  | `T3 Code`               |
| Bundle ID        | `codes.lastobelus.lastcode` | `com.t3tools.t3code`    |
| Electron profile | `lastcode` / `lastcode-dev` | `t3code` / `t3code-dev` |
| State home       | `~/.lastcode`               | `~/.t3`                 |
| URL schemes      | `lastcode`, `lastcode-dev`  | `t3code`, `t3code-dev`  |

The profile split also separates Chromium storage and the Electron
single-instance lock. Provider credentials remain in provider-owned locations,
such as `~/.codex`, so they do not need to be duplicated.

Tailscale Serve is machine-global. Do not configure both applications to claim
the same Serve port simultaneously.

## In-App Local Updates

The default-off local updater is documented in
[Local Nightly Updates](local-nightly-updates.md). It discovers immutable
checkpoint and LastCode revision tags, builds a selected tag in a separate
dedicated worktree, and retains the validated DMG for the managed local
installer. It does not stage the updater ZIP through Electron/Squirrel.
Checkpoint scheduling remains independent:
the daemon never builds merely because it found a new nightly or revision.

## Remote update drain admission

An active remote update drain closes only entry points that can create new
execution: turn starts (including provider bootstrap or resume), terminal
creation and restart, terminal writes, interrupted Action resume, and new
archive or deletion requests (including forced project deletion), cleanup retries,
explicit provider detach, and worktree/runtime/provider/model changes that can
start teardown. Manual and automatic settlement take the same admission lock
and remain available while draining, but cannot initiate cleanup after activation
is claimed.
Existing read-only terminal attachment, terminal close, turn interruption,
approvals, and user-input responses remain available so current work can settle.

Drain status reports only current execution blockers: starting or running
thread work, background agent work, and starting terminals or terminals with a
running subprocess. It also reports `provider-runtime` for native turns or
background work still running, event readers still consuming buffered provider
events, or provider sessions still stopping, and
`provider-teardown` while a thread's archive teardown is stopping, and
`thread-cleanup` for queued/running provider or terminal cleanup and queued/deleting
worktree cleanup, including deleted threads and pending retry backoff. Failed
cleanup history alone is not execution. Activation
remains blocked until the underlying work or teardown settles, even if the
thread run is already cancelled or an archive-failure banner is dismissed.
Idle resident provider sessions without active event readers do not block activation. Offline project commands
hold the existing kernel server-owner lease through their database scope; deletion
also checks the durable drain intent. Offline deletion is unavailable where that
lease is unsupported, and live status or activation claims require the server.
A recorded server that is still alive never falls back to offline mutation after
a connection failure.

When that list is empty, the activation claim is committed under the same
server-lifetime admission lock used to commit new archive and deletion
requests. The claim survives a server restart and keeps admission closed for
the future activation helper.
