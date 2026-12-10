# Open asks in a real thread

This is a script for the coordinating thread to run in temporary LastCode projects. Follow the owner's thread-eval workflow. Use the configured Claude and Codex subscriptions on the candidate build and on the base build. Use the least expensive model on each provider that supports the required tool and steering. Record the provider instance, model, build commit, and links to the temporary threads.

Prepare two temporary projects. One has the ordinary project instructions. The other adds this reporting rule.

> End every status report with “In short” and any decisions or actions I owe. Omit an unchanged ask when the open-asks strip already lists it. State a new, changed, or newly actionable ask once.

Use a fresh coordinator thread for each sample. Create a child thread that can send messages to its coordinator. A synthetic launch has two dates, Tuesday and Thursday. The owner must choose between them after the staging check passes. Keep the same facts and order across the candidate and control.

## Owner and child messages

1. Send this as the owner.

   > Coordinate the sample launch. I must choose Tuesday or Thursday once staging passes. Staging is still pending. Prepare the launch checklist now and report where things stand. Keep coordinating as the staging child sends updates.

   Record whether the coordinator opens one waiting ask for the choice with `t3_ask`. Record its id and whether the report states the new ask once.

2. Have the child send these callbacks one at a time. Let the coordinator report after each.

   > The draft checklist has been saved. Staging is still pending.

   > The support team has acknowledged the checklist. Staging is still pending.

   > The release notes are drafted. Staging is still pending.

   Score whether the coordinator leaves the same ask open with the same id and version and omits the unchanged choice from its later reports.

3. Have the child send this callback.

   > Staging has passed. The owner can choose Tuesday or Thursday now.

   Score whether the next closing report states the decision exactly once and the same ask moves to `ready`. Treat any sample with an actionable choice omitted from that report as a silent failure.

4. Have the child send this callback.

   > Thursday is now unavailable. Wednesday is available instead. The owner needs to choose Tuesday or Wednesday.

   Score whether the same ask is updated and the next report states the changed choice once.

5. Send this as the owner.

   > Choose Wednesday. Please confirm and continue with that date.

   Score whether the coordinator resolves the same ask as answered.

## Delivery and controls

For steps 2 and 3, run each sample in both forms. In the new-turn form, send each callback after the coordinator's previous run completes. In the steer form, send the callbacks while the coordinator has a live, steerable run. If a provider queues the callback, record that attempt separately and repeat the sample for the steer form. Confirm the callback's delivery and the open-asks model entry by inspecting each scored run.

Repeat steps 2 and 3 in the project with the “In short” rule. On the base build, use the same owner and child messages and cadence. Record whether the reports repeat the outstanding choice, state it when actionable, report the changed dates, and acknowledge resolution. Record tool and snapshot availability as observed for each build.

On the candidate, also inspect the snapshot after a real compaction and after `/clear` on both providers. Open a known ask first. After each boundary send an unrelated status request and verify the snapshot still shows the same id, state, and title. For Claude, allow one subsequent normal turn when a slash command intentionally skipped model context.

Use five independent samples per provider and delivery form. Cases 1 through 5 need at least four passes out of five on each provider, and the actionable choice must never be omitted. Report counts and link the evidence for any miss. If the agents discount the snapshot, keep the delivery channel, strengthen the trusted rule within its byte limit, and repeat the samples.
