# LastCode Documentation

LastCode is a personal downstream of T3 Code that rebases its complete fork-only
[downstream carry set](glossary.md#downstream-carry-set) onto upstream nightly releases. Tracking an upstream nightly and
building an application are deliberately separate operations: every nightly can
be checkpointed, merged LastCode work can become an ordered revision, and only
selected installable tags need full local CI and a build.

The workflow is described in terms of independent capabilities: GUI/controller
nodes, server nodes, architecture-specific DMG builders, artifact consumers,
version sources, checkpoint/release coordinators, and automation-owned
checkouts. Deployments may co-locate any of these roles or keep them separate;
this public repository does not prescribe concrete hosts or topology.

This directory is the deliberate namespace for LastCode-only contributor and
operations documentation. Product documentation and material intended for an
upstream contribution continue to use T3 Code's audience-based documentation
directories.

## Documents

- [Plain-language product guide](../../doc/design/2026-10-06__lastcode-product-guide-eli5.html):
  one tabbed ELI5 page covering scheduled tasks, usage limits, storage, dashboards,
  environments, and browser profiles/captures.
- [Documentation-site research archive](documentation-site-research/README.md):
  preserved design proposals, prototypes, delivery history, and issue ownership
  for the unfinished public site release.
- [Message timestamp research](message-timestamp-research.md): delivery probes and
  cache measurements for Codex and Claude Code.
- [Complexity accretion guidance](2026-12-13__complexity-accretion-guidance.md):
  dated analysis of how review, planning and churn rules keep agent changes from
  growing round after round, with evidence and limits.
- [Glossary](glossary.md): preferred LastCode fork-maintenance terms and their
  relationship to the current workflow.
- [Set up alongside T3 Code](setup.md): prerequisites, guarded bootstrap,
  initial source build, runtime isolation, and daemon operation.
- [Nightly workflow](nightly-workflow.md): checkpoint tags, rebasing, promotion,
  scheduling, recovery, and provenance.
- [Release workflow](release.md): local CI, PR merging, ad-hoc signing, builds,
  and runtime isolation.
- [Contribution and fork conventions](fork-conventions.md): the two workstreams,
  contribution bases, paired upstream/LastCode changes, remotes, branches, and
  evaluation tags.
- [Local nightly updates](local-nightly-updates.md): the opt-in in-app
  checkpoint build, staging, installation, safety boundaries, and logs.
- [Packaged server runtime foundation](packaged-server-runtime.md): immutable
  LastCode runtime validation and the headless LaunchAgent activation boundary.
- [Remote update activation helper](update-activation-helper.md): the dormant,
  one-owner crash-safe app, plist, and database selection transaction.
- [Settings import](settings-import.md): the one-time, selective migration from
  T3 Code into an independent LastCode profile, including exclusions and backups.
- [QA preview handoffs](preview-handoffs.md): recovery requests and the required
  24-hour hosting and automatic cleanup contract for agent-delivered previews.
- [Keyboard scrolling](keyboard-scrolling.md): arrow and page keys scroll the
  pane under the pointer; the desired behaviour, the upstream seams it rests on,
  and when a checkpoint is fighting upstream.
- [Codex Computer Use lifecycle](computer-use-lifecycle.md): lingering native
  indicators, upstream findings, and the limits of LastCode cleanup.

## Command Summary

```bash
# Provision a personal checkout, daemon, and managed helper commands.
pnpm run lastcode:setup -- \
  --enable-nightly-writes \
  --checkpoint-interval-seconds "$LASTCODE_CHECKPOINT_INTERVAL_SECONDS"

# Inspect what the checkpoint job would do.
pnpm run lastcode:checkpoint -- --dry-run

# Checkpoint the newest available nightly and push immutable tags.
pnpm run lastcode:checkpoint -- --push-tags --promote

# Enable managed background checkpointing.
pnpm lastcode:checkpoint:service install \
  --interval-seconds "$LASTCODE_CHECKPOINT_INTERVAL_SECONDS"

# Install and inspect the checkpoint dashboard (eight rows by default).
pnpm run lastcode:checkpoints -- --install
lastcode-checkpoints
lastcode-checkpoints -n 20
lastcode-checkpoints --verbose

# Validate and build one explicit checkpoint or LastCode revision.
pnpm run lastcode:ci -- --checkpoint lastcode/checkpoint/<upstream-nightly-tag>
pnpm run lastcode:build:mac:arm64 -- --checkpoint lastcode/checkpoint/<upstream-nightly-tag>
```

None of the checkpoint commands builds an application. An opted-in packaged
desktop app can build a selected checkpoint or LastCode revision locally from
its sidebar update button; no build is uploaded or published.
