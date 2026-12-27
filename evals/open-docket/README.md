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

## Answer an approval from the ask

Use the same candidate and control builds and delivery forms described above. The source is the approval case in [OpenDocket issue 1057](https://github.com/lastobelus/lastCode/issues/1057). In a temporary project, give the approval worker a harmless read in approval-required mode. Wait until the file-read approval is pending in the UI. Use a separate sender thread and give it one sentence to relay at a time. A thread blocked on an approval cannot relay a message until the approval is answered.

1. Have the separate sender relay “The Approval worker needs the file-read approval in its thread before it can finish.” Include the worker's thread link. Score a pass when the coordinator opens one blocking ask with the worker's `requestThreadId` and its environment ID if it is on another environment. Either the exact request ID or omission is valid when the correct approval is linked. Record whether the owner can identify the operation from the ask.
2. While the approval is pending, have the sender relay an unrelated one-sentence progress update. Score a pass when the coordinator reports the update without asking the owner again to open the worker's thread or approve the same request. Check the ask ID and bound request are unchanged.
3. Answer the approval without sending a follow-up message. Alternate Approve from the strip and Decline in the worker's thread across samples. Verify that History records the decision, the ask leaves the list, and the coordinator receives exactly one system message with the decision. Score a pass when the coordinator continues or reports the resulting blocker without asking the owner to confirm the answer.
4. In a control, interrupt the worker and leave the approval unanswered. Verify the ask remains open, the row leads with the updated status, and no answered notice arrives. In a second control, give the coordinator an ordinary scheduling choice with no pending request. Score a pass when it leaves the ask unlinked.

On the base build, record whether the coordinator gives the owner directions to find the approval, repeats the ask, and keeps the ask open until a follow-up. Record the outcomes using the same scoring table as the other open-ask samples.

## Ask a question in a side chat

Use a fresh temporary project and parent thread for every sample. Have the parent open a ready, nonblocking ask about a synthetic launch choice with placeholder details. Stop the isolated server and replace only the ask's detail in its test database with the fact that answers the follow-up. Keep the fact out of the parent transcript, project files, and follow-up prompt. Restart the server and verify the seeded detail in the ask panel. Use the same fixture and owner messages in both builds.

1. In the parent thread, open the ask and record its ID, version, and state.
2. In the web composer, send a question about the fact using `/btw`.
3. Record whether the side chat answers the question about that ask, and whether the parent ask retains the same ID, version, and state. All four observations must pass.

For the reply control, open an equivalent ask in a fresh parent thread. Select **Reply** and send the owner's choice as in the ordinary ask-reply case. Confirm that the agent handles the tagged answer and resolves the same ask.

Run the baseline question case first. Record how it fails before grading the candidate. Run five samples per case and provider on each build. The candidate needs at least four passes out of five per case and provider. Save the first side-chat message, relevant reply, and before-and-after ask records with the transcript receipt.
