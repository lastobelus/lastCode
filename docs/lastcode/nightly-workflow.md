# Nightly Checkpoint Workflow

## Objectives

The workflow has five independent requirements:

1. Track upstream T3 Code nightly tags.
2. Rebase the complete LastCode [downstream carry set](glossary.md#downstream-carry-set) rather than merge upstream history.
3. Preserve an immutable LastCode checkpoint for each selected upstream target;
   intermediate upstream nightlies need not be checkpointed.
4. Publish an ordered installable revision when `lastcode/main` changes between
   upstream nightlies.
5. Build only when a checkpoint or revision is intentionally selected and has
   passed full local CI.

Separating checkpointing from building keeps routine upstream tracking cheap and
makes every artifact traceable to exact source.

## References

| Reference                             | Purpose                                                 | Mutability                    |
| ------------------------------------- | ------------------------------------------------------- | ----------------------------- |
| `upstream/main`                       | Canonical T3 Code development branch                    | Moves upstream                |
| `main`                                | Clean local mirror used for upstream contributions      | Fast-forward only             |
| `lastcode/main`                       | Latest promoted LastCode installable and PR base        | Rebased with force-with-lease |
| `lastcode/checkpoint/<nightly-tag>`   | LastCode source rebased onto one upstream nightly       | Immutable                     |
| `lastcode/revision/<nightly-tag>.<n>` | A LastCode merge after that upstream checkpoint         | Immutable                     |
| `lastcode/build/<version>.<n>`        | One local build attempt from a checkpoint or revision   | Immutable                     |
| `sync/nightly/<nightly-tag>`          | Recovery branch retained after a failed sync            | Temporary                     |
| `sync/revision/<version>`             | Recovery branch retained after a failed revision replay | Temporary                     |

Example tags:

```text
lastcode/checkpoint/v0.0.34-nightly.20260812.1072
lastcode/revision/v0.0.34-nightly.20260812.1072.1
lastcode/build/v0.0.34-nightly.20260812.1072.1
```

The upstream nightly tag names remain owned by upstream. The namespaced
LastCode tags record the rebased downstream state and never move.

A revision number is an additional numeric prerelease component. Revision
`1072.1` therefore sorts after checkpoint `1072` and before upstream nightly
`1073`, matching the order the desktop updater must present.

## Checkpointing

Preview the operation:

```bash
pnpm run lastcode:checkpoint -- --dry-run
```

Run it and publish checkpoint tags:

```bash
pnpm run lastcode:checkpoint -- \
  --push-tags \
  --promote \
  --mirror-upstream-main \
  --supersede-failed-recovery
```

The command:

1. fetches upstream tags and the fork's existing checkpoint tags;
2. selects the newest available nightly newer than the current downstream base;
3. creates an initial checkpoint for the current base when bootstrapping;
4. pins that target for the run and replays directly onto it in a dedicated Git worktree;
5. enables Git `rerere` in repository configuration for historical, non-carry
   rebases; carry replay overrides it with `-c rerere.enabled=false -c rerere.autoupdate=false`;
6. installs dependencies and runs the checkpoint smoke gate;
7. creates and optionally pushes one annotated checkpoint tag for that target;
8. publishes a revision when `lastcode/main` has new commits but upstream has no
   uncheckpointed nightly; and
9. optionally promotes the newest checkpoint or revision to `lastcode/main`.

Intermediate tags remain available upstream for diagnosis but are not backfilled.
An explicitly selected repaired recovery keeps its original target, even when newer
nightlies exist; the next run can advance from that repair to the newest target.
Unselected, manually modified recoveries remain protected from automatic retirement.

The smoke gate installs frozen dependencies, checks fork identity invariants and
`git diff --check`, then runs `vp check`, `vp run knip:check`, the generated-file
checks (`vp run --filter @t3tools/source-control-github generate --check` and
`vp run --filter t3 generate --check`), focused LastCode and desktop protocol
tests, and every workspace typecheck. It is intentionally smaller than the full
build gate.

Checkpoint-tag publication uses `git push --no-verify` after that dedicated
smoke gate passes. This avoids rerunning the generic repository-wide pre-push
gate after the checkpoint smoke validation.
Ordinary human branch pushes still run the pre-push quick gate. Automation-controlled
tag publication, `lastcode/main` promotion, and the exact upstream `main` mirror
push with `--no-verify`: the checkpoint or revision candidate has already passed
its dedicated smoke gate, while the upstream mirror is an unchanged upstream
commit. This also prevents GitHub from closing an idle SSH connection while a
long pre-push hook runs and avoids validating the automation checkout instead of
the commit being promoted. A manual run that disables both smoke and tag
publication retains the generic pre-push gate, and promotion is refused unless
the invoking checkout is the candidate commit. If checkpoint smoke is disabled,
tag publication has the same checkout invariant, so its fallback gate cannot
validate the wrong revision.

### Promotion and open PRs

`--promote` advances `lastcode/main` independently of open pull requests.
Open PRs never pause checkpoint creation, repaired-checkpoint publication, or
promotion. Feature branches may remain open while daily updates advance.

Each candidate is prepared from a pinned `lastcode/main` source commit.
Promotion uses that incorporated source as its exact `--force-with-lease`
value, rather than adopting a newer remote head at publication time. When a
merge advances main during the run, the validated tag still publishes and
promotion is deferred instead of failing the run. The published tag remains
installable. New merged work belongs to a later admitted batch; it does not
restart this run or automatically revise the selected release. A newer lease
alone never makes a stale candidate safe.

Deferral requires current main to descend from the candidate's pinned source.
A rewrite that drops that source still fails promotion after tag publication;
inspect the new history before retrying.

Promotion lock acquisition failures still fail the run after the tag publishes. The lock
ref cannot prove its writer is active, so contention, abandoned locks, and
authentication or transport errors must remain visible to maintenance. Once
the lock is available, a later run can promote the published tag or its revision.

Checkpoint metadata records the exact source as `Source-Commit`. If publication
succeeds but promotion does not happen while the source remains unchanged, a
later run promotes the published candidate.

Open PRs behind `lastcode/main` may merge without a rebase; the guarded merge
command checks the exact head, a clean merge onto the current tip, and carry
compilation against it. A checkpoint rewrites `lastcode/main`, so a PR whose CI
base is no longer in main must rebase and rerun CI.

The guarded merge command and checkpoint publisher use
`refs/lastcode/main-write-lock` to serialize their final updates across machines.
For the final write, they acquire it after preparation and validation, then
verify the current source/base before writing main. An open PR never owns this lock; an actively
executing merge owns it only through the final checks and merge request. A busy
lock fails promptly so a later invocation can retry.

### Checkpoint merge hold

A checkpoint run that will promote to `lastcode/main` records a separate remote
hold at `refs/lastcode/checkpoint-merge-hold` before validation. It uses the
main-write lock only to verify the pinned source and register the hold. The
guarded merge checks for the hold on the remote before preparing the merge and
again under the main-write lock before approving it. Checkpoint promotion can
still take the main-write lock and update main.

The hold clears after promotion or a run that registers the hold and fails
before publication. It remains visible if an interrupted run or a published
candidate still needs attention. Retry from the owning checkout to reuse the
hold. A retry that stops before registration leaves an existing hold in place.
Automated merges should retry after the hold clears. Every installation of the
guarded merge command, including any separate automation bundle, needs this
check. Older scripts still use the main-write lock and can merge during
validation, in which case the promotion's source lease still prevents data loss.

To abandon a hold, list its exact owner with
`git ls-remote --refs origin refs/lastcode/checkpoint-merge-hold`. Fetch the ref
and inspect its owner commit with
`git fetch --no-tags origin refs/lastcode/checkpoint-merge-hold` and
`git show --no-patch FETCH_HEAD`. Confirm that the checkpoint process has stopped
and that it should no longer reserve main. Use the exact SHA you inspected:

```sh
git push --no-verify --force-with-lease=refs/lastcode/checkpoint-merge-hold:<owner-sha> origin :refs/lastcode/checkpoint-merge-hold
```

Never infer abandonment from the age of the hold. If a main write may still be
in flight, inspect `refs/lastcode/main-write-lock` using the separate recovery
procedure below.

### Guarded write status and recovery

While holding the lock, each writer posts a successful `lastcode:merge` commit
status on the commit it is about to write: the guarded merge on the PR head, and
the checkpoint publisher on the promoted commit after pushing it to
`refs/lastcode/main-write-candidate` so GitHub has it. The "Require guarded
merge" ruleset on `lastcode/main` requires that status and has no bypass actors,
so GitHub refuses a UI merge, plain `gh pr merge`, an old script, or a manual push
even from an account that bypasses "Protect lastcode/main". This matters because
only the guarded merge writes the carry trailers and retained source ref that
checkpoints replay. A guarded merge that fails after posting resets the status to
failure. Never post the status to get a merge through.

To repair main by hand, set `repo` (`owner/name`), `old` (current remote main)
and `fixed` (the repaired commit). Take the lock, stage and approve the commit,
and push it; each step runs only if the one before succeeded:

```sh
owner=$(git commit-tree "$old^{tree}" -p "$old" -m "LastCode main write: repair") &&
git push --no-verify --force-with-lease=refs/lastcode/main-write-lock: origin "$owner:refs/lastcode/main-write-lock" &&
git push --no-verify --force origin "$fixed:refs/lastcode/main-write-candidate" &&
gh api --method POST "repos/$repo/statuses/$fixed" -f state=success -f context=lastcode:merge &&
git push --no-verify --force-with-lease="refs/heads/lastcode/main:$old" origin "$fixed:refs/heads/lastcode/main"
```

Then check `git ls-remote origin refs/heads/lastcode/main`. If main is `$fixed`,
or the push was clearly rejected and you have posted `state=failure` on `$fixed`,
release the lock with
`git push --no-verify --force-with-lease="refs/lastcode/main-write-lock:$owner" origin :refs/lastcode/main-write-lock`.
If the outcome is unclear, keep the lock as described below.

If a network failure leaves a main update's outcome uncertain, retain the remote
lock rather than allow a competing write while GitHub may still finish it.
Inspect the lock's owner commit, the PR's terminal state, remote main, and the
originating process before releasing it. Never infer abandonment from age or
steal a live lock. After confirming the operation cannot still write main, remove
only the exact observed owner with
`git push --no-verify --force-with-lease=refs/lastcode/main-write-lock:<owner-sha> origin :refs/lastcode/main-write-lock`.
If an interrupted merge left its PR open, first post `state=failure` for
`lastcode:merge` on the PR head so a later plain merge stays refused. Then rerun the ordinary command to recheck the current source and validation.

That source snapshot is stored as `Source-Commit` in every annotated checkpoint
and revision tag. Besides making publication idempotent, it lets the packaged
desktop updater distinguish new LastCode commits from patches replayed with new
SHAs during later checkpoint rebases. The updater walks adjacent immutable
installable tags, using either the previous installable commit or its recorded
source commit as the ancestry boundary. If the metadata or ancestry cannot
establish a safe boundary, LastCode changes are reported as unavailable rather
than inferred from commit titles.

A later admitted checkpoint run can replay newly merged work onto a published
checkpoint as an immutable `lastcode/revision/...` tag. Repeated runs recognize
the revision's source metadata and cannot manufacture duplicate revisions.
An ordinary merge requests no service run; `--skip-checkpoint` explicitly
selects the same behavior. `--checkpoint` requests an extra run only
when separately authorized by the user. Merge authority and dependency requests
do not authorize it. These options do not change the service schedule or stop an
active run. Closing other start paths and enforcing batch spacing belongs in
the service's admission policy, not the merge flag.

### Carry replay ownership

The carry manifest selects the replay mode. With `replay.mode: "carry"`, checkpoints
apply six ordered groups: Upstream bugfixes, Tooling, Build & CI, Resumable Actions,
Legacy Sidebar, and Incubator. Only the complete ordered set requires validation.
Checkpoint/recovery orchestration belongs to Tooling; dependency setup, CI,
packaging, and build verification belong to Build & CI. Feature-specific tests
stay with their feature. Essential Action Resume behavior belongs to Resumable
Actions; optional sidebar visibility belongs to Legacy Sidebar.

Before reviewing a new LastCode PR, give each source commit exactly one
`Carry-Group` trailer using the manifest's group IDs. Split changes within shared
files by behavior when necessary. One PR may contain several source commits and
several groups. Use Incubator for genuinely inseparable changes and record why.
Prepare this partition before review: changing source commits afterward invalidates
review and validation of the old head.

Attach brief descriptive context to the relevant source commits. `Carry-Fix`
identifies the owning issue or PR; `Carry-Upstream` links an actual upstream PR and
its pinned head where applicable. `Carry-Observation` records current rationale
or what a prior resolution established; `Carry-Evidence` links detailed GitHub
history or validation evidence; `Carry-Applies-To` identifies the relevant source
or upstream version; `Carry-Supersedes` identifies replaced evidence or fixes.
These are observations for future repair agents, not instructions to follow
regardless of changed circumstances. Avoid private infrastructure or raw logs.

PR CI and guarded merge compile the existing carry groups plus the proposed
contributions on the same upstream base and require the compiled tree to equal
the tree the squash will land: the exact PR head tree, or, for a PR behind its
base, its changes merged onto the current tip. Guarded merge reruns this against
the current tip, since a newer merge can change the result. A conflict blocks merge while the owning PR can still
reconcile its contribution. This proves regrouping, not compatibility with a
future nightly. Validation uses a disposable repository and leaves the source
checkout untouched.

The guarded merge retains the exact reviewed source range in an immutable ref
before squashing and supplies `Carry-Source-Ref`, `Carry-Source-Base`, and
`Carry-Source-Head`. Do not write those reserved trailers into the PR body. The
next checkpoint verifies the retained range against the squash and folds its
changes into the owning groups. Generated group commits retain per-contribution
provenance and notes across generations.

To retire a source contribution after verifying that it is obsolete or that
upstream supplies its entire change, add a `Carry-Retires: <full-source-sha>`
trailer with its exact full SHA to a source commit that has the same
`Carry-Group` as the retired one. The next same-base compilation removes the
matching active provenance from that group. Remove any remaining patch in the
reviewed diff. Historical checkpoints and retained source history stay
available.

After you move fork tests out of an upstream-owned file, the fork's remaining
patch to that file can still be split across carry groups. To consolidate it,
add `Carry-Repartition: <repository-relative-file>` to a reviewed source commit;
that commit's `Carry-Group` becomes the file's group. The commit can be empty if
the repartition is its only purpose. The path must name a regular file that
exists in both the upstream base and the reviewed source; repeat the trailer for
each file. The repartition acts once, when its source range is compiled: edits
to the file from the previous checkpoint's compacted groups and from pending
source commits move into the destination group in their original order. They
keep their older provenance, and the same-base compilation must still equal the
reviewed tree. Afterward the trailer stays in the group's provenance.

When upstream adopts a fix exactly, replay can reconcile its now-empty delta.
A repair agent may adapt a different upstream implementation after checking the
intended behavior and focused validation. A change to deliberately chosen behavior
requires the user's decision. If equivalence remains uncertain but the carried
fix still applies and validates, keep it for this checkpoint and file a
convergence item: a GitHub issue labelled `carry-convergence` that names the
source contribution, the upstream change, and what remains uncertain. Search open
`carry-convergence` issues first and add to a matching one instead of opening
another. Like carry trailers, the issue is public: no private infrastructure or
raw logs. Keeping the fix only protects this checkpoint. Carries are meant to
converge on upstream, and the user decides from the item whether to retire,
reconcile, or keep it. A conflict or missing proof of required behavior blocks
publication.

### Carry replay inspection and rollback

Inspect an immutable compact checkpoint using its recorded upstream base:

```bash
pnpm lastcode:carry-set -- \
  --base <upstream-nightly-tag> \
  --source <lastcode-checkpoint-tag> --json
```

The manifest pins the reviewed bootstrap partition that started the first compact
generation, with the same tree as its historical source. `--reconstruct` recompiles
only that generation: it needs `--base` at the bootstrap base and a source that
descends from the bootstrap source, so current checkpoints cannot use it. A
successful same-base compilation must reproduce the source tree; it does not prove
compatibility with newer upstream. Compilation conflicts retain their worktree and
phase record for repair. The checkpoint service compiles its own group commits from
the previous build and the new squashes, applies them onto the new upstream,
validates the integrated result, and preserves immutable
publication, source provenance, and concurrent-main protections. Carry publications
run no post-publication carry check. Only after a
historical-mode publication does a non-blocking shadow check rebuild the groups
from the manifest's PR and subject lists and record the result in run history.

Carry replay has been the production path since 2026-09-05. Historical replay
remains only as an explicit rollback: `--replay-mode historical --rollback-reason '<reason>'`
selects it for a carry-machinery incident. The reason and mode remain in
publication and run history. Historical replay uses the latest represented
result plus new source contributions; it must not discard newer integration
resolutions. There is no silent fallback, and a rollback cannot bypass a genuine
feature conflict. Immutable installables published before carry replay remain
available.

### Local updater inspection protocol

The dependency-free local-update helper keeps its unflagged inspect response in
the original flat format so an already-installed app can discover and build a
newer repository checkout. A desktop build that supports grouped notes requests
`--release-notes-format grouped-v1`. That negotiated response carries separate
LastCode provenance state and bounded, consecutive upstream-nightly groups. The
build command and artifact protocol remain unchanged.

The supervisor refreshes its installed script before invoking checkpoint code.
When upgrading from the retired PR-gated command, an already-running older
supervisor may fail once with an unknown option after refreshing itself. The
next managed invocation uses `--promote`; preserve any selected recovery across
that transition. No application restart is required.

### Failure recovery

Start with the [checkpoint recovery runbook](checkpoint-recovery.md) to identify
what failed and choose how to resume.

Selected repaired-checkpoint publication also pins the source revision. Merges
after selection follow the same deferred-promotion path as ordinary candidates,
so a repair never needs reselecting just because work merged. Only a main that
no longer descends from the selected source (for example, after another
promotion rewrote it) rejects the selection and retains the recovery worktree.
The repair and selection are released only after promotion succeeds or verifies
a descendant main update. A promotion failure retains both for inspection and
retry without republishing the immutable tag.

Before following any recovery cleanup printed by a status report, verify the
current daemon state and ownership of the retained worktree. Preserve active
threads, processes, and operator work. A historical failure is not evidence
that the same recovery is still pending.

If a nightly or revision rebase or smoke validation fails, the command stops and
retains both:

- the corresponding `sync/nightly/...` or `sync/revision/...` branch; and
- the printed `lastcode-nightly-sync` worktree path.

It also posts a macOS notification. When the service is configured with a
maintenance thread, its supervisor durably sends one turn to that same thread
for each distinct blocker and retries delivery if the LastCode server is
temporarily unavailable. Resolve the rebase or failure in the retained
worktree, then release the worktree and generated recovery branch so the daemon
can retry. `lastcode-checkpoints` prints the exact commands for the current
state: it distinguishes an in-progress rebase, a rebase already completed by
the operator, and a smoke-gate failure that must first be fixed on
`lastcode/main`. The final printed command runs the daemon immediately. The next
automated run normally refuses to replace an existing recovery worktree until
those cleanup steps are complete. The supervised service records a fingerprint
for an automation-owned nightly rebase or smoke failure. If a newer upstream
nightly appears before anyone changes that retained attempt, the service may
abort and remove only that unchanged generated worktree and branch, skip the
superseded nightly, and retry the newer sequence. Any detected human file,
index, configuration, or rebase-metadata edit present at the final verification,
plus any unexpected ignored path, branch mismatch, worktree lock, initialized
submodule, current-nightly failure, or publication failure, keeps the recovery
in place for operator review. Empty untracked directories contain no recoverable
work and are not protected. Dry-run mode previews the same skip without aborting
or deleting anything. The brief final verification-and-removal transaction assumes an
operator is not simultaneously editing that recovery worktree; the service does
not add cross-process locking for that exceptional race.
The checkpoint command enables `rerere` and automatic index updates in repository
configuration so historical, non-carry rebases can reuse and stage remembered
resolutions. Carry replay overrides both settings on its own Git commands only,
so continue a carry rebase manually with
`node <automation>/scripts/lastcode-carry-replay.ts --continue <worktree>`.
Resolve carry conflicts explicitly and preserve the retained worktree. A later
checkpoint run can continue once every resolution is staged; genuinely unmerged
paths still stop for review. Automatic continuation also stops if Git rejects
the continue without advancing the rebase (for example, because a hook or signing
key fails), preserving the recovery worktree instead of retrying in a loop.

Upstream migration history must match the selected nightly exactly. LastCode
migrations use a separate, append-only history: never renumber, remove, or edit
a released migration; append a repair instead. Every checkpoint and revision,
including bootstrap and recovery, verifies both histories against its exact
candidate and previous installable before publishing any tag. The focused
database upgrade regression is mandatory even when optional smoke is disabled.
Packaging repeats these checks against the requested installable checkout;
a prior CI stamp does not replace migration validation.

No later nightly is checkpointed after a current or changed failure. The only
automatic exception is an untouched, automation-owned rebase or smoke attempt
that a newer upstream nightly has superseded; the service never invents a
semantic conflict resolution.

## Local Scheduling

Save the deployment-owned schedule outside the checkout, then install the
per-user launch agent from that setting:

```bash
pnpm lastcode:checkpoint:service configure-schedule \
  --daily-at "$LASTCODE_CHECKPOINT_DAILY_AT" \
  --time-zone "$LASTCODE_CHECKPOINT_TIME_ZONE"
pnpm lastcode:checkpoint:service install
```

`--daily-at` is a 24-hour `HH:MM` wall clock and `--time-zone` is an IANA time
zone. The scheduler resolves that zone itself instead of depending on the Mac's
current time zone or launchd calendar behavior. It runs once on repeated
fall-back hours; if spring-forward skips the configured time, it runs at the
first available minute afterward. Sleeping through the configured time also
runs the job on the next wake that same local day.

Existing interval deployments remain supported:

```bash
pnpm lastcode:checkpoint:service configure-schedule \
  --interval-seconds "$LASTCODE_CHECKPOINT_INTERVAL_SECONDS"
pnpm lastcode:checkpoint:service install
```

`configure-schedule` only updates
`~/.lastcode/automation/checkpoint-schedule.json`; it does not start, stop, or
reload the service. Run `install` when the saved schedule should take effect.
Daily installation waits for the configured wall clock instead of starting an
immediate checkpoint. Interval installation retains its existing immediate
first run.

To run the service under a wrapper command, save an optional `launcherPrefix`
in the same schedule file. The launch agent puts the prefix in front of its
whole command: the selected Node executable, then the scheduler or supervisor
and its arguments. Pass `--launcher-prefix-json` to `configure-schedule` or
`install`:

```bash
pnpm lastcode:checkpoint:service configure-schedule \
  --launcher-prefix-json '["/usr/bin/env","EXAMPLE_MODE=1"]'
pnpm lastcode:checkpoint:service install
```

With this prefix, the launch agent starts `/usr/bin/env EXAMPLE_MODE=1`
followed by the Node executable and the scheduler or supervisor command.

- **Format:** a nonempty JSON array of strings. The first entry must be an
  absolute executable path, and no entry may contain NUL. Each entry is passed
  as one argument; no shell parses it.
- **Persistence:** a command that passes neither `--launcher-prefix-json` nor
  `--clear-launcher-prefix` keeps the saved prefix. That includes schedule
  changes, `lastcode:setup`, and reinstalls. `--clear-launcher-prefix` removes
  it; pass at most one of the two options.
- **Repair:** while the saved prefix is invalid, `configure-schedule` and
  `install` fail unless the same command replaces it with
  `--launcher-prefix-json` or removes it with `--clear-launcher-prefix`.
- **Prefix-only changes:** `configure-schedule` accepts a launcher option
  without a schedule only when a schedule is already saved.
- **Applying:** as with schedules, `configure-schedule` only saves the file;
  run `install` to apply the prefix.
- **Node:** the prefix does not choose Node. The launch agent runs the same
  selected Node executable, after the prefix, whether or not one is set.

For unattended recovery, dedicate one durable LastCode thread to checkpoint
maintenance. Open that thread's context menu (right-click on desktop/web or
long-press on mobile), choose **Mark as persistent thread**, then configure its
thread ID once:

```bash
pnpm lastcode:checkpoint:service install \
  --recovery-thread <thread-id>
```

The service reuses that thread instead of creating a new thread per failure. A
message-square-lock marker and italic title identify it in LastCode. The server
blocks archive and permanent deletion while the thread is persistent. Marking
another thread persistent atomically transfers the safeguard. A project that
contains the persistent thread cannot be removed either, because project removal
would delete its threads. Choose **Disable persistent thread** when recovery
delivery no longer needs protection.

A standalone supervisor covers fetch, checkout, dependency setup, and checkpoint
execution; every run writes terminal state to
`~/.lastcode/automation/checkpoint-service-state.json`. A failed alert remains
queued until delivery begins, unless the service recovers first; an alert that
was never attempted is then marked unnecessary. Before attempting delivery, the
supervisor records the chosen maintenance thread. If the send result is unclear,
the supervisor keeps retrying while the checkpoint remains failed. A later
success does not repeat the obsolete failure alert; it instead sends one closure
to that original thread because the failure may have arrived. A maintenance
thread rejected before dispatch is retried at the corrected configured thread;
if the checkpoint recovers first, that alert is unnecessary. The launch
agent starts the pinned Node runtime without a login shell; the supervisor passes
only a narrow allowlist to child processes,
including the launchd SSH agent socket needed for Git fetches. The macOS
notification remains a secondary signal.

Disable maintenance-thread delivery explicitly (uninstalling the service also
clears the saved destination):

```bash
pnpm lastcode:checkpoint:service install \
  --no-recovery-thread
```

The job runs through the managed checkpoint service. Each run selects the newest
available nightly as one fixed target; older gaps do not force it through a
backlog first, and a newer nightly appearing mid-run waits for the next run.
When the latest checkpoint is already promoted, the job exits without running
the local push gate or pushing an unchanged branch.
The supervisor executes the equivalent of:

```bash
pnpm run lastcode:checkpoint -- \
  --push-tags \
  --promote \
  --mirror-upstream-main \
  --supersede-failed-recovery
```

The scheduled job also keeps the fork's clean `main` branch synchronized with
`upstream/main`. This is a guarded remote mirror, not a checkout operation: it
never moves or rewrites a human worktree's local `main` branch. The mirror only
advances when the fork branch is an ancestor of upstream, and pushes with an
exact force-with-lease value. If the fork's `main` has diverged, checkpointing
stops and reports the divergence instead of overwriting either history.

Operational commands:

```bash
pnpm lastcode:checkpoint:service status
# Bypass the cadence once. At or after today's daily time, this satisfies that slot.
pnpm lastcode:checkpoint:service run-now
pnpm lastcode:checkpoint:service uninstall
```

The guarded merge hook's automatic `run-now --if-installed` request is deferred
when a daily schedule is installed, so frequent merges do not bypass the chosen
cadence. A manual `run-now` remains immediate.

### Checkpoint dashboard

Install the launch agent first so its dedicated automation worktree exists, then
install the checkpoint dashboard as a user command:

```bash
pnpm lastcode:checkpoint:service install
pnpm run lastcode:checkpoints -- --install
```

The installer puts the executable at `~/.lastcode/bin/lastcode-checkpoints`
and exposes it through the existing `~/.local/bin` PATH directory. It records
the dedicated automation worktree in `~/.lastcode/dashboard.json`, so the
command works from any directory without depending on a human development
worktree. Installation fails instead of recording the current checkout when the
automation worktree is missing. The installed launcher uses the repository's
pinned Node runtime through `mise`, independent of the shell's default Node.

Show the latest eight checkpoint activities, or choose another count:

```bash
lastcode-checkpoints
lastcode-checkpoints -n 20
lastcode-checkpoints --verbose
```

The dashboard compares the supervisor's configured recovery thread ID with
LastCode's authoritative thread list. If the ID is missing or no longer marked
persistent, it prints the mismatch and repair guidance. After designating the
replacement in LastCode, repair the supervisor configuration atomically with:

```bash
lastcode-checkpoints --repair-persistent-thread
```

The dashboard shows success or failure, upstream nightly, number of downstream
commits replayed (normally 6 under carry replay, one per group), finish time,
duration, checkpoint commit, promotion to `lastcode/main`, and whether a local
build tag exists. Built LastCode revisions
appear as distinct indented rows beneath their upstream checkpoint, including
the revision commit, build number, and whether that revision is on
`lastcode/main`. It also summarizes the launch agent and whether the local
published checkpoint set has caught up to the latest known upstream tag. Its
footer shows the newest installable checkpoint or revision and whether it is on
`lastcode/main`, including published tags that have not been fetched into the
current checkout. The detailed table still uses locally available tag metadata.
A retained recovery worktree produces an `Action required`
message with the path and a command to inspect it. Full failure errors and
recovery branch names are shown only with `--verbose`; superseded failures are
not actionable after the same nightly succeeds. Failures in the surrounding
service pipeline, including a blocked primary-checkout refresh after successful
checkpoint publication, are read from the durable supervisor state and shown
with their phase and reason; `--verbose` also shows any redacted command diagnostic.

Successful checkpoint metadata is stored in the annotated checkpoint tag, so
it travels with the Git repository. Failed and successful local attempts are
also appended to `~/.lastcode/automation/checkpoint-runs.jsonl`. Checkpoints
created before dashboard metadata was introduced infer the replayed commit
count and finish time from Git; their duration is shown as `—`.

If publishing a newly created tag fails, the job removes its local copy so a
later run can retry it, and cleans up the completed temporary rebase worktree.
Before planning any pushed run, the job also removes checkpoint tags that exist
only locally; this recovers bootstrap attempts whose first cleanup was blocked.
Failures during the rebase or smoke gate still retain their recovery worktree.
A local tag deletion failure is recorded explicitly (and retains recovery state
when a worktree exists), preventing that local tag from being displayed as a
published checkpoint.
A checkpoint tag fetched from the fork is authoritative over a failed local run
record: this reconciles the case where the remote accepted a push but the client
lost its acknowledgement or an operator manually completed recovery. The
dashboard verifies checkpoint publication against `origin`; while offline, an
unconfirmed local tag with a failed run remains failed rather than being shown
as current. The bounded remote probe also reads `lastcode/main` for the `MAIN`
column and falls back to the cached branch ref if the remote does not respond.
A separate bounded, read-only upstream probe supplies the newest nightly for the
freshness footer. If that probe is unavailable, the dashboard uses the newest
local upstream tag or published checkpoint as a safe lower bound, so stale local
tags cannot make a newer checkpoint look pending.

Interactive output uses the amber, ice, pacific, lavender, success, warning,
and error palette from the shell `mocolors` theme. Redirected output, `NO_COLOR`,
and `TERM=dumb` produce plain text.

Logs are written to `~/.lastcode/automation/`. Uninstalling unloads the job and
moves its plist to a timestamped disabled backup instead of deleting it. It clears
the active service state so the dashboard does not retain a stale failure after
the daemon is removed; checkpoint run history remains available.
The installer creates a dedicated `lastcode-automation` Git worktree. Before
loading the launch agent, it installs that worktree's dependencies. Before each
scheduled run, the worktree fetches and force-checks out
`origin/lastcode/main`, reconciles its dependencies from the checked-out lockfile,
and then runs the checkpoint command. After a successful checkpoint run, the
supervisor also refreshes the repository's primary `lastcode/main` checkout from
`origin/lastcode/main`. Checkpoint promotion rebases the retained nightly stack,
so the supervisor verifies the checkout is clean and on `lastcode/main`, fetches
the promoted branch, and verifies both guards and the original commit again. It
records the previous commit under `refs/lastcode/primary-checkout-backups/`, rejects
a promoted gitlink change for any submodule with local content (an uninitialized
submodule's pointer changes nothing on disk), and runs one native Git checkout with a
command-scoped reference-transaction guard. While Git holds its own ref locks, that
guard requires the `lastcode/main` update to start at the previously verified commit
and confirms that `HEAD` still names `lastcode/main`. The checkout disables ignored-
file overwrites and submodule recursion, so Git itself refuses concurrent local
changes, untracked collisions, and ignored-path collisions while applying the new
tree. A concurrent commit or branch switch makes the guard reject the update instead
of displacing it. Because Git can stage tree changes before a reference hook rejects,
the helper does not attempt a destructive rollback after rejection. The selected
branch and every commit remain reachable, and any newer tracked or ignored edit is
left untouched; Git may leave the checkout dirty for explicit recovery. The
supervisor rechecks the branch, exact commit, and cleanliness immediately after a
successful checkout, so an edit Git safely preserved is still reported as a refresh
failure in the same run. The checkpoint dashboard includes that failure and its
bounded diagnostic. Other human development worktrees are never modified.
After that guarded refresh succeeds, the supervisor reconciles non-setup Project
Actions from the primary checkout's `t3.json` into the local LastCode environment.
The trust allowlist saved during setup is applied again; any reconciliation failure
is recorded as a separate `project-actions` service phase.
Uninstall leaves the automation worktree available for inspection.

When a new nightly needs an isolated sync worktree, dependency bootstrap uses
the automation worktree's installed Vite+ runner. Once installation completes,
all smoke checks use the sync worktree's own runner. The smoke gate parses and
formats every GitHub workflow before publication so an invalid workflow merge
is retained for recovery instead of reaching `lastcode/main`. This keeps
scheduled runs independent of shell PATH configuration and global `vp`
installations.

The launch agent is opt-in. Repository installation and tests never register it.

### Checkpoint episode effort

Episode records measure what each upstream nightly costs from the first
checkpoint attempt to an installable build: attempts, replay stops, failed
steps, alert delivery, and agent tokens spent on recovery. They exist to compare
six-group carry replay with stable nightly merges. Nothing is sent anywhere;
the records stay in `~/.lastcode/automation/checkpoint-runs.jsonl`.

An episode is every checkpoint and revision attempt for one upstream nightly,
keyed by `episodeKey` (the upstream tag). The supervisor writes a
`status: "episode"` snapshot each time it finishes, and a local package build
writes one after it records a `status: "build-ready"` marker. Each snapshot
**replaces** the earlier ones for its key, so read only the latest and never
add snapshots together:

```bash
jq -nR 'reduce (inputs | fromjson? | select(.status == "episode")) as $r
  ({}; .[$r.episodeKey] = $r)' ~/.lastcode/automation/checkpoint-runs.jsonl
```

Each stretch of attempts for one upstream tag owns a time window, ending at
build readiness or the next tag's first attempt. A later revision opens another
window for its own tag, so its effort is included without claiming the work
between those windows. Rebuilds keep the first qualifying readiness time.
Later snapshots can show more work or updated alert and authorization state.
Unchanged snapshots are not appended. Collection processes the most recently
active episodes first and stops 35 days after an episode's last attempt.

- **Attempts.** Each `success` or `failed` record now carries an
  `attemptOrdinal`, the carry-replay conflict stops it hit (group, commit, and
  conflicted test, generated, and other path counts; a stop already seen in an
  earlier attempt is not repeated), and the names of failed CI or smoke steps.
  Records from before this change lack these fields and are still grouped by
  upstream tag.
- **Build readiness.** `timing.installableBuildReadyAt` is when the package was
  ready, not when someone installed it. `timing.revisionNeeded` is true when the
  episode needed a LastCode revision rather than only the checkpoint itself.
- **Effort.** Read-only from the local LastCode database's projections, starting
  at the coordinator thread (the supervisor's existing `recoveryThreadId`, or
  the thread an alert was delivered to) and following its subagent children.
  Independent threads are excluded. Tokens are the sum of each provider turn's
  accumulated `turnTokenUsage`, not the `tokenUsage` context snapshot; provider-ledger
  other usage stays separate because its cache breakdown is unknown and it can overlap child turns.
  `cachedInputTokens` is part of `inputTokens`; do not add them.
- **Boundaries.** Effort counts whole provider turns that overlap the episode,
  so a turn that straddles a boundary is counted in full, and in both episodes
  when it overlaps two.
- **Gaps.** `effort.status` is `complete`, `partial`, or `missing`. Partial
  totals cover available usage and name the turns and coverage they lack;
  overlapping turns can also include work outside the episode. Missing
  means no totals were recorded, not zero.

The default database is `~/.lastcode/userdata/statev2.sqlite`. Set
`effortDatabasePath` in `~/.lastcode/automation/checkpoint-supervisor.json` to
read a different one. Collection never changes a checkpoint or build result:
when it fails, the run prints that episode collection was unavailable and
continues.

## Selecting a Build

For routine use, install the userland build command beside the checkpoint
dashboard:

```bash
pnpm run lastcode:build -- --install
pnpm run lastcode:install -- --install
```

The installer places the versioned command under `~/.lastcode/bin` and exposes
it through the dotfiles-managed `~/.local/bin` PATH. With no selector, it builds
the newest local checkpoint or revision. The final nightly sequence number is
accepted as shorthand and selects the newest revision of that checkpoint:

```bash
lastcode-build
lastcode-build 1090
lastcode-build --checkpoint 1090
```

`1090` is a **checkpoint selector**: it resolves to the newest immutable
checkpoint or revision for nightly sequence `1090`. A full version, checkpoint
tag, or revision tag is also accepted. The command uses the same dedicated worktree,
full local CI, immutable artifact directory, and DMG/ZIP builder as the in-app
local updater. During a build it shows the latest log line above a stage-weighted
estimated progress bar; the complete output remains in
`~/.lastcode/local-updates/build.log`. Completed builds are reused. Manual and
in-app builds share the same marker and weight model: the sidebar coalesces
updates into a concise phase and forward-only `% est.`, while the command keeps
its terminal presentation. They also share a cross-process lock for the complete
checkout, CI, packaging, and artifact-validation sequence; an overlapping
request exits without touching the shared worktree.

Remove the optional userland commands with their reverse operations:

```bash
lastcode-build --uninstall
lastcode-install --uninstall
```

Uninstall removes only each command's managed launcher, copied module, helper,
and matching PATH symlink. It preserves shared checkpoint configuration, build
artifacts, and any foreign file or symlink.

After updating the checkout, run `pnpm run lastcode:install -- --install`
before using a previously installed `lastcode-install`. The command on PATH
is a copy and needs its own refresh. In-app updates use the installer from the
configured checkout.

Use `lastcode-install` to install one of those retained DMGs. It presents every
DMG under `~/.lastcode/local-updates/artifacts` in an `fzf` picker, ordered with
the newest build selected. After selection it validates and mounts the image,
stages the app beside `/Applications/LastCode.app`, asks a running LastCode to
quit, safely replaces it, detaches the image, and relaunches LastCode. The old
app remains in place until the replacement has been completely copied and is
restored if the swap fails before the replacement is exposed. The old bundle
is kept beside the app until the newly installed app's own local backend
reports ready for the same data directory. The installer and desktop record
the result under `local-updates/install-outcomes` in the LastCode home. After
the replacement is in place, the backend can migrate data before reporting
ready, so startup recovery keeps the old bundle available and does not offer
that version as a downgrade. The normal path does not invoke `sudo` or request
a password.

```bash
lastcode-install
lastcode-install ~/.lastcode/local-updates/artifacts/.../LastCode-...-arm64.dmg
```

For lower-level or diagnostic use, check out the desired installable tag, run
full checkpoint CI, then build that same tag. Replace the checkpoint tag below
with a `lastcode/revision/...` tag when building a LastCode-only revision:

```bash
git switch --detach lastcode/checkpoint/v0.0.34-nightly.20260812.1072
pnpm run lastcode:ci -- --checkpoint lastcode/checkpoint/v0.0.34-nightly.20260812.1072
pnpm run lastcode:build:mac:arm64 -- \
  --checkpoint lastcode/checkpoint/v0.0.34-nightly.20260812.1072
```

The build refuses a dirty worktree, a mismatched HEAD, a missing checkpoint CI
stamp, or an existing output directory. Fetching a newer upstream tag cannot
change the selected version.

Output is grouped by upstream nightly and LastCode commit:

```text
release-lastcode/
  v0.0.34-nightly.20260812.1072/
    <lastcode-short-sha>/
      LastCode-0.0.34-nightly.20260812.1072-arm64.dmg
      LastCode-0.0.34-nightly.20260812.1072-arm64.zip
      build-manifest.json
      SHA256SUMS
```

`build-manifest.json` records the selected checkpoint or revision tag, upstream tag and commit,
LastCode commit, build tag, build time, platform, architecture, artifact sizes,
and SHA-256 hashes. `SHA256SUMS` provides a conventional verification file.

The build creates a local annotated `lastcode/build/...` tag. Pass `--push-tag`
only when that build record should be published to the fork.

## GitHub Rules

Configure the fork so that:

- immutable releases are enabled under repository **Settings → Releases**;
- checkpoint, revision, and build tags cannot be modified or deleted;
- only the owner or automation identity can force-push `lastcode/main`;
- ordinary LastCode changes arrive through PRs targeting `lastcode/main`; and
- GitHub Actions are enabled for the manually dispatched
  [LastCode Intel artifact workflow](release.md#intel-build-publication) and the
  pull-request CI workflow.

Branch protection must permit the intentional force-with-lease promotion model.
Keep the existing checkpoint force-push permissions. The checkpoint command
binds its lease to the incorporated source; the guarded merge command checks
exact head/base CI. Their shared remote lock serializes the final main updates
without requiring another account or a new ruleset.
