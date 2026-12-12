# OpenDocket plan for reducing status churn

An incoming message from another agent gives a coordinator work to do. It should speak to the user only when the user needs a decision, an outcome, or news that changes their expectations. This proposal adds a way to see the work in OpenDocket between those messages.

## 1. Give the coordinator an audience test

Before replying on an agent-initiated turn, consider what the user would do differently, learn that matters, or be able to use after reading the reply. If there is no concrete answer, do the work and finish quietly.

| Event                                              | Proposed response                                     |
| -------------------------------------------------- | ----------------------------------------------------- |
| A reviewer approves                                | Stay quiet.                                           |
| CI passes                                          | Stay quiet.                                           |
| A child finishes an intermediate step              | Stay quiet.                                           |
| A child reports a problem the coordinator can fix  | Fix it quietly.                                       |
| A usage limit hits and automatic recovery is armed | Stay quiet unless it materially changes expectations. |
| The user needs to make a decision                  | Open or update an ask in OpenDocket.                  |
| An expected result becomes usable                  | Report it.                                            |
| A significant assumption turns out to be wrong     | Report it.                                            |
| A promised deadline becomes unlikely               | Report it.                                            |
| The overall assignment finishes                    | Report it.                                            |
| The user sends a message                           | Respond normally.                                     |

Significance depends on the assignment. If the user asked for a specific PR to merge, that merge is an outcome worth reporting. If it is the third of twelve PRs in a larger assignment and the user did not request individual merge reports, recording progress may suffice.

## 2. Put the work record in OpenDocket

Explore a single collapsible status summary in the chat as part of OpenDocket. Its asks answer “What do you need from me?” The summary would answer “What's happening?”

> **Working · 3 agents · 7 steps completed** ▸\
> Building a new default reply mode. Waiting on final validation.

Use the progress information LastCode already records where possible. Expand the summary to see the work history, links to child threads, individual results, outstanding dependencies, and recovery arrangements. Update the summary in place without adding chat messages, marking the thread unread, or sending a notification. The user should be able to open the thread and tell whether work is moving, blocked, or finished.

## 3. Walk through a sample coordinator thread

| What happened                                                            | Proposed response                                                 |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| A child confirmed it paused after the user made a yes-or-no decision     | Stay quiet. The user already knows the decision.                  |
| Review notes were recorded                                               | Stay quiet. The administrative work is done.                      |
| A coordination skill merged and became available to use                  | Send a short report. The user's working environment changed.      |
| A pending-status indicator merged and work on a status detector started  | Record progress unless the user requested the merge notification. |
| The status detector PR opened                                            | Stay quiet.                                                       |
| The default reply mode draft PR opened                                   | Stay quiet.                                                       |
| A model hit a temporary usage limit and recovery was arranged            | Stay quiet.                                                       |
| The status detector merged                                               | Record progress.                                                  |
| The user answered a question about recovering an image in a child thread | Stay quiet. The user already answered.                            |
| A review model hit its weekly limit and delivery slipped                 | Open an ask about waiving the review.                             |

In this example, ten events produce one ordinary report and one ask. The coordinator still handles all ten events.

## 4. Learn the threshold from historical decisions

Start with roughly 100 historical agent-initiated turns from several kinds of coordinator workflows. For each case, preserve the context available immediately before the coordinator responded. Withhold its actual response and everything that happened afterward. Have several models independently choose one of these actions, then identify where they disagree.

- Remain silent.
- Update progress.
- Open or update an ask.
- Report to the user.

Show the user the 10–15 most informative disagreements with enough context to decide.

> A child reports that its PR merged. Two other changes remain underway. You authorized automatic merging and haven't asked for individual merge reports.
>
> **Silent** · **Progress only** · **Tell me**

Use those choices to calibrate the audience test before changing coordinator guidance broadly. Measure both the interruptions caused by unnecessary reports and the harm caused by missed reports.

| Metric                                                    | What it measures                 |
| --------------------------------------------------------- | -------------------------------- |
| Unnecessary reports per 100 callbacks                     | Interruption cost                |
| Important events incorrectly suppressed                   | Cost of silence                  |
| Output tokens per completed assignment                    | Efficiency                       |
| Times the user asks for status                            | Whether progress is easy to find |
| Time from a blocker arising to the user learning about it | Delay in surfacing blockers      |

Weight missed important events much more heavily than unnecessary reports.

Prepare sanitized fixtures and grade saved traces offline. Run any future live model samples as genuine LastCode threads in temporary projects owned by the evaluation operator, on the configured provider subscription. Follow the LastCode live-thread workflow when starting or resuming a sample. If the required build, subscription model, or native tool is unavailable, identify the blocked sample and missing prerequisite, leave that sample pending, and continue the independent offline work. See [choosing eval evidence](../../evals/README.md#choose-the-evidence).

## 5. Make quiet completion a supported outcome

LastCode already handles some [background completions and notifications](../../apps/web/src/components/ThreadNotificationCoordinator.logic.ts). Explore an explicit quiet completion operation, conceptually `finish_silently()`, so a coordinator can make its intent clear across providers and harnesses.

- The run completes successfully and its work and tool calls stay inspectable.
- The run needs no placeholder assistant message.
- The run generates neither a completion notification nor a new unread indicator.
- Existing unanswered requests and unread messages remain visible.
- The coordinator still has to continue the work and arrange recovery when needed.

## 6. Eliminate wakes that require no judgment

Even a quiet turn costs input tokens. Use the historical evaluation to identify events that consistently require no judgment and could be handled by LastCode before waking the coordinator.

For example, a coordinator with three reviewers could register a condition to wake when all three finish or anyone finds a blocker. The first two routine approvals could be recorded without waking the coordinator. Explore this only after learning which events can safely be handled that way.

## In short

Start with historical replay and a small preference exercise. Then support quiet completion and use the evidence to decide which events can skip waking the coordinator. The aim is for a coordinator to handle fifty events over a working day while leaving the user two messages worth reading.
