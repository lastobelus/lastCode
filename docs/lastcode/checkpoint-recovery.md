# Checkpoint recovery runbook

Use this when an automated checkpoint fails or appears stuck. For the exact
replay, validation, and selection commands, follow
[Resuming a repaired checkpoint](release.md#resuming-a-repaired-checkpoint).

## Find where the run stopped

Run `lastcode-checkpoints --verbose` and match the report to the current attempt.
Note the upstream nightly, pinned source, failure phase, and retained checkout
if there is one. Check whether the service is still running and whether the
exact checkpoint or revision tag already exists on the push remote. A failed
service result can occur after tag publication, and an old incident can remain
visible after a later attempt succeeds.

- **Dependencies or service startup.** Reproduce missing-tool errors with the
  runtime and PATH the supervisor uses. An interactive shell resolving `pnpm`
  gives no assurance that the service can find it after a Node change. The
  supervisor refreshes its installed script from the automation checkout on each
  run. Make durable script fixes in source.
- **Carry replay or candidate validation.** Preserve the retained checkout and
  its Git metadata. Confirm the current state and ownership before acting on
  cleanup commands printed by an older report. A newer nightly can
  [retire an untouched, automation-owned replay or smoke failure](nightly-workflow.md#failure-recovery).
  If you need to preserve it during investigation, use `git worktree lock` on
  the retained checkout once you've confirmed its identity and ownership.
  Unlock it when that protection is no longer needed so the service can finish
  cleanup. Keep the recovery thread in a separate checkout, since promotion can
  remove the retained checkout before verification or packaging is done.
- **Publication or later.** Check which operation failed before repeating a
  build or rewriting anything. See [Finish a published checkpoint](#finish-a-published-checkpoint).

## Resolve replay and prove the candidate

Read the conflict dossier if the failure links one. Record the pre-replay head,
the pinned upstream `onto`, and conflicted or repaired paths across every carry
group. Read the current behavior contract when a merge touches a documented
seam such as [keyboard scrolling](keyboard-scrolling.md). Escalate incompatible
product behavior under that contract. When independent work remains, record
the decision in Open Docket so it can be answered while recovery continues.

After replay, follow the release workflow's selection and regeneration order.
Make repair commits in the retained checkout and run the gate in its separate
QA checkout. From inside the checkout you intend to format, use repository-relative
paths and honor formatter exclusions. Preserve generator output byte for byte,
including the web route tree. If you run a generator or a build to investigate,
check `git status --short` immediately afterwards. A regenerated tracked file
can otherwise fail the final clean-tree check even when every CI step passed.

The recovery gate already checks repository-wide formatting, lint, and types.
Its tests are selected by path and replay overlap, with extra coverage for
changed upstream web browser tests, the SSH device script, and a bounded set of
carried server tests that directly import changed server code. It also runs
server activity fixtures when the orchestration contract changes. Clean merges
can still break consumers beyond that selection, especially test fixtures and
mocks that build shared data independently. Use the affected contracts and
callers to choose supplemental checks, including server stories, browser,
mobile, or small-package suites when relevant. Before spending another Full CI
pass on a known intermittent failure, fix it or show that the affected suite
passes repeatedly under comparable conditions. A single isolated pass is weak
evidence for a failure seen under load.

Before final selection, refresh `origin/lastcode/main` and check what arrived
since the retained candidate's source. Incorporate missing downstream work per
the release procedure. Compare the final selected **tree** with the gated tree
before requesting `run-now`. Leave the retained checkout untouched during Full
CI. Run required integrated client QA in the separate checkout alongside CI.

## Diagnose Full CI before retrying

Read the matching run's complete failure list (`failingSteps` in checkpoint
history or the [retained Full CI report](release.md#validating-a-checkpoint-manually)).
The end of a log can show only the last failure. Read each failed check's output
and distinguish blocked checks from independent failures. Fix the failure batch
before the next pass. Keep the exact candidate and validation-tool revisions
with the evidence, so a retry can be compared to the right run.

- **Silent test step or leaked processes.** Check the watchdog's last process
  sample or the launcher error's surviving-process list. The workspace test
  watchdog uses output and CPU progress, and an ownership failure can stop the
  pass before other checks run. A `wait-checkpoint` timeout only limits the
  observer. Verify the service and candidate are still active before declaring
  failure. If an authorized stop is necessary, verify the exact PID, start time,
  and ancestry against this run before acting.
- **Generated checks and migrations.** A passing focused gate leaves the Full
  CI publication checks and the pre-tag migration validation outstanding. For a
  migration failure, use the pinned upstream and previous installable when
  investigating. Preserve upstream migration history and append any LastCode
  migration repair. If GitHub reports stale translation catalogs, run
  `vp run i18n:check` in QA. The local upstream catalog-order check covers a
  different invariant.
- **Build output collision.** Read the path named by the builder. Ownership
  records can recognize unchanged output across a reboot. Files the builder
  cannot verify are left in place. Confirm the affected checkout and the
  file's origin before moving it aside, then retry the same build.
- **Low disk space.** Check free space on the affected volume before retrying.
  Removing files may reclaim little immediately on macOS if local snapshots
  still reference their blocks. Recheck available space after cleaning up
  disposable outputs, and preserve active worktrees and rollback artifacts.

For an unpublished candidate, apply fixes through the
[repair and revalidation procedure](release.md#repairing-a-defect-found-during-concurrent-qa-or-checks).
If the run is still active, keep any investigation or repro in QA until it
exits. Use the service wait wrapper for the active run and follow its wake
instructions.

## Finish a published checkpoint

- **Promotion deferred or failed.** Main can advance if another writer lacks
  the [checkpoint merge hold](nightly-workflow.md#checkpoint-merge-hold). Keep
  the exact tag, selection, and worktree while checking the original source
  against current main. Retry promotion through the service. A main rewrite
  that dropped the selected source requires inspection and explicit selection
  before another attempt. Treat a failed lock acquisition separately and use
  [guarded write recovery](nightly-workflow.md#guarded-write-status-and-recovery).
- **Post-publication failure.** Check the service phase. If the post-publish
  command failed, the service retries that command for the exact tag before
  making the version available. A later checkout refresh or Project Actions
  failure can occur after publication. Verify the tag and promotion before
  repairing the surrounding service step.
- **Candidate defect found after publication.** Preserve the immutable tag.
  If promotion is pending, keep the selection and retained checkout until
  promotion finishes. Then follow the
  [revision procedure](release.md#publishing-a-revision-while-newer-nightlies-are-on-hold).

For an authorized package build, run
[`lc-run package --tag <exact-installable-tag>`](release.md#local-builds) from the
requesting thread's checkout. A new build needs that checkout's Vite+ runner to
bootstrap the package worktree. If it is missing, run `./scripts/lc-run prepare`
in the requesting checkout first. Verify the artifact manifest and checksum
against the exact tag and commit. If an Intel upload failed, check for an existing
exact-tag artifact before using the [Intel retry workflow](release.md#intel-dmg-build-publication).
Report publication, promotion, client QA, and packaging as separate outcomes.
Installation and restart need separate authority.
Once those checks are finished, release the disposable QA checkout if it has no
remaining consumer. Keep evidence you still need outside it.
