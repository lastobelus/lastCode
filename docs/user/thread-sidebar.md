# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Filter the thread list

On web and desktop, open **Projects** beside Search. If you have multiple environments, expand **All environments** and uncheck the ones you want to hide. This also hides their drafts and search results. Check **All environments** to show everything again.

The app remembers your choices on this device. New environments appear by default. If you hide the last environment that contains your selected project, the filter switches to **All projects**. If you uncheck every environment, the app remembers the project and restores it when you select an environment that contains it.

## Organize with tags

Use **+Tag** below a thread's title, or right-click its sidebar row and choose **Tags…**.
On mobile, tap the tag button in the header. Search matches partial spellings. Paths such as
`work/client` let you filter by `work` and include its nested tags, even when no
thread has `work` itself. Adding or removing a tag changes only that exact tag.

Use the sidebar's tag filter to find matching threads across projects. Suggestions
come from unarchived threads, including settled ones; **Archived only** searches
the archive instead on web and desktop. Tags stay
independent of thread placement, annotations and work status. **Settings → LastCode**
has separate controls for the header and sidebar UI; hiding either keeps the tags.

## Pause before going offline

Enable **Environment pause button** in **Settings → LastCode** for each environment
where you want it. It is off by default. The sidebar button pauses only the
environment running on this computer. To pause a remote environment, or to pause
from mobile, use its control in **Settings → Connections**. Each control shows
that environment's own pause state.

Click **Pause** once. Each active thread receives an ordinary “pause to go
offline” message. Automatic thread wake-ups are held until you resume, even if
you reconnect or restart. PR watches stop polling while paused. Scheduled tasks
follow their usual missed-run policy when you return.

The environment is quiet once its agents stop and its real background work ends:
background commands and cleanup still count as unfinished.
Browser previews keep running and don't need to stop before you move your laptop.
Progress is shown while threads stop, but you don't need to watch it.

The button turns into **Resume** (play) as soon as you pause. Click it at any
moment, even while threads are still pausing. It sends “resume” only to threads
that received Pause, and cancels pause messages that haven't been delivered yet.

If a pause or resume message can't be delivered, the thread stays listed with
the error. Open **Manage pause** and choose **Retry pause** or **Resume** for the
failed message. Archived or deleted threads don't receive Resume.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a thread initially keeps its folder. When the inactivity rule in
  [automatic worktree cleanup](./project-settings.md#permanent-deletion-and-generated-files)
  is enabled, a scratch folder is saved and removed after every thread using it is archived
  or deleted and the inactivity delay has passed. You can restore it from Saved workspaces
  in Settings.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to make the folder a project in place. To start a repository, choose **Initialize Git** in [Git actions](./source-control.md#show-git-actions).

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Send and go to next** (web/desktop): Press the same shortcut in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

To generate a fresh title from the conversation, open a thread's context menu and choose
**Regenerate title**. While T3 Code is generating it, the action reads **Regenerating…** and cannot
be selected again. The option is hidden when the connected environment needs a server update.

### Organize related threads

Ask an agent to create a group thread and move existing conversations under it.
Parents can nest to any depth, and moving a parent brings its children along. A thread
and its parent must be in the same project and environment.

Organizing changes only where a thread sits. It doesn't change the thread's owner,
stop or move running work, or change who receives a delegated task's result. A delegated
child that its task still owns can't move until it is released. To see a group, ask the
agent to list a parent's children. To undo a move, ask it to restore the previous placement.

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are settled. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a settled group's name creates a separate group.

- **Add threads** (web/desktop): Open a thread's sidebar menu and choose **Add to group…**. When the menu has more organize actions, it is under **Organize**. In the dialog, pick a group, or type a name and click **Create group**. **Remove from group** takes a thread out.
- **Add threads** (mobile): Long press a thread and open **More** (iOS) or **More → Organize** (Android). **Add to group** lists the groups to join and **New group…**, which asks for a name. When there is no group to join, **Add to group…** asks for a name right away. For a thread already in a group, **More → Group** (iOS) lists the other groups, **New group…**, and **Remove from group**; on Android, **Move to group** and **Remove from group** show.
- **Add several threads** (web/desktop): Select the threads and right-click one of them. Choose **Add to group**, then pick a group or **New group…**. When there is no group to join, **Add to group…** opens the same dialog. In both menus, **Add** becomes **Move** when the thread, or any selected thread, is already in a group.
- **Start a thread in a group** (web/desktop): Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group. In **Active**, groups list above ungrouped threads.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: On web and desktop, grouped rows follow your sidebar row settings and show the provider icon without the model name. On mobile, rows show only the details that differ between the group's threads.
- **Collapse a group**: Click or tap its heading. Groups in **Snoozed** and **Settled** start collapsed. On web and desktop, a collapsed group shows its most urgent thread status in place of the count. Mobile shows a status dot. Working and waiting threads take priority over unread results. The thread you have open stays visible. Each device remembers which groups you opened or closed.
- **Act on the group**: Right-click the group's heading or open its **⋯** menu (web/desktop), or long press the heading or tap its **⋯** (mobile). It ungroups the group's threads, or opens **Edit group** to change its name and icon. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Settled and archived threads do not count, and a thread that waits on you stays awake.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile cannot start a thread in a group, drag threads, or add several selected threads to a group; use web or desktop for those. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works). On web and desktop, drop a thread on another project's folder to open **Move to project…** with that project chosen.

On web and desktop, set **Settings → General → Project order** to **Manual**, then drag a project heading onto another heading to move the folder and its threads. Pinned projects stay above unpinned projects.

## Read and unread replies

On web and desktop, use **Mark unread** in a thread's menu to return to a completed reply
later. **Mark read** acknowledges it without sending a message. Both actions also work on a
selection; threads with no completed reply cannot be marked unread.

## Choose the LastCode sidebar

On web and desktop, enable **Settings → LastCode → Appearance → LastCode sidebar**
for the LastCode project tree, annotations, and family controls. It is off by default.
While enabled, use the tree button or the **Sidebar: Toggle Presentation** shortcut to switch
between LastCode and the v2 sidebar for this session without changing the setting.
With LastCode off, the same control turns the setting on. Turn the setting off to return to the v2 sidebar.

**Family status subheaders**, in the same Appearance settings, is on by default. Turn it off
to show the family status and child count in the parent row while keeping the child tree.

## Thread annotations in LastCode

A thread has one current Markdown annotation at a time, for notes, headings, lists, task lists, and
tags. In the LastCode sidebar, open a thread's context menu and choose **Annotate thread…**. Once a
note is current, the menu offers **Edit Annotation…** and **Resolve Annotation…** instead. The
current annotation adds a short dotted yellow underline to the thread timestamp; hover it to read,
edit, or resolve the note without opening the thread.

Opening an annotated thread shows a compact yellow note above the composer, with its first line
and edit timestamp. Expand it to read the full Markdown; your expanded or collapsed choice is
remembered for that thread across navigation and reloads. Choose **Edit** to open the existing
Markdown in the editor. You can dismiss the note for the current visit without deleting or resolving it.

The conversation minimap has a yellow marker for each annotation: solid for the current note, faded
for resolved notes. An annotation needs a user message to anchor it. A new note starts at the newest
user message, and resolving it moves the marker to the latest user message. Editing or reopening
keeps the anchor in place.

Resolved annotations disappear from the sidebar and composer but keep their minimap markers. Choose
**Annotate thread…** to start a new note; your resolved notes stay as they are. Hover a resolved
note's marker to edit it or reopen it. Only one note can be current, so to reopen an older note,
resolve the current one first or copy what you need into it.

Use **Hide thread until** in the annotation editor to put a thread aside until newer LastCode
checkpoints are installed, another thread is archived, a pull request is merged, or a date and time
in your local time zone arrives. Threads it owns hide with it. You can leave the note empty when
you add a trigger. An open thread stays visible while you view it, and a thread that needs your
answer or approval stays visible until you respond. You can also find hidden threads through a
direct link or by searching for their titles in the command palette.

Choose **Show now** on the annotation to bring the thread back early, or resolve the annotation to
clear the trigger. A revealed thread comes back unread and the annotation records why it returned.
Deleting the target thread or closing the target PR also brings the thread back with an explanation.

When waiting for checkpoints, you can ask the agent to validate its work when the thread
reappears. LastCode sends one validation request with the checkpoint version when the wait ends.

**Settings → LastCode → PR checks for hidden threads** controls how often the environment checks PR
triggers. The default is 15 minutes. Pausing the environment pauses PR checks. Date, archive, and
checkpoint triggers keep running.

## Worktree cleanup in LastCode

When you delete a thread and choose to delete its worktree, the thread stays in the sidebar until
the server finishes that cleanup. **Deleting** means removal is active. **Deleting (Queued)** means
another worktree from the same repository is being removed first; hover the row to see which
thread it is waiting for. Cleanup for different repositories can proceed at the same time.

If cleanup fails, the row changes to **Cleanup failed**. Select anywhere on that row to see the
error and choose **Retry**, **Copy details**, or **Keep worktree**. LastCode resumes unfinished
cleanup after a server restart. On mobile, long-press a failed row to choose **Retry** or
**Keep worktree**.

## Environment artwork

Dev and Nightly environments can identify themselves with artwork at the top of the sidebar and in
the send button. Choose **Artwork**, **Version pill**, or **None** in Settings under environment
identification. Artwork is recolored to match each built-in theme. Custom themes use the **Version
pill** fallback because their colors are not controlled by T3 Code.

## LastCode sidebar scale

When the LastCode sidebar is enabled, LastCode can make its project and thread rows more compact.
Open **Settings → LastCode → Appearance** and adjust **Scale LastCode sidebar** from 50% through 100%. The 75%
mark is labeled as a useful compact reference point. The default is 100%, and your selection is
stored locally and retained when LastCode restarts.

This setting compacts project headings and thread rows while keeping project favicons, action or
status icons, remote cloud indicators, and relative timestamps at their standard size. The
LastCode header, Search field, Projects heading, drafts, status notices, and footer also stay at
their standard size. On desktop, **View → Actual Size**, **Zoom In**, and **Zoom Out** continue to
zoom the whole application and compose with the LastCode sidebar scale.
To keep the same status colors while using less horizontal space, enable **Compact status
indicators** in **Settings → LastCode → Appearance**. LastCode thread rows then show only the
colored status icon; the full status remains available as a tooltip. This preference is off by
default.

Use **Status icons** in the same settings section to choose a circle, square, diamond, triangle,
or right-pointing triangle for each agent status. Each shape supports an outline, a solid fill,
or an outline with a 50% fill. Colors and status meanings stay the same. New statuses use a solid
circle until you choose another icon; resetting Status icons restores solid circles for all statuses.

To hide the worktree icon beside threads that use a dedicated worktree, turn off **Show worktree
indicators** in **Settings -> LastCode -> Appearance**. The icon remains visible by default.

## Environment icons in LastCode

Open **Settings → LastCode → Environments** to choose the icon color for the primary machine and
each saved remote environment. **Default** preserves the semantic icon treatment for each surface;
a custom color is shown at full strength in sidebar rows, project headings, and thread details. The
icon beside each environment name previews the selection.

Remote environments use a Server icon. The primary machine uses a Laptop icon, which can be shown
or hidden in thread cards and LastCode thread rows with **Show local icon**. LastCode rows reserve the
same icon space either way so their columns stay aligned. Mixed LastCode project groups always show
one icon for every environment in the group, including the primary machine, with duplicate
environments collapsed to one icon.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).   |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement** runs even while your apps are closed. By default, the server settles a thread after 7 days of inactivity or when [its PR](#link-a-pull-request) merges or closes. Active work, pending questions or approvals, and background work the agent is waiting for block automatic settlement. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**. When an agent merges a PR or is woken by its merge or close, it can keep the thread open if work or a question for you is left.
- **Per-thread override**: Click the thread's title above the chat → **Auto-settle behavior → Never** to exempt a single thread.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Archive and restore a thread family

Archiving includes grouped threads, subagents, and owned work in other projects on
the same machine.
If any family member is working or has unread replies, a confirmation lists it.
Owned conversations you've typed in, and what they own, stay open unless you include
them. The confirmation lists work on each directly linked machine. A machine that is
offline, refuses access, or needs an update stays listed while the local archive finishes.
Open **Linked archive status** in **Archived threads** to retry. Review the
machine's conversations if they were unavailable or changed after your review.
When more than one operation is listed, choose by its archive date.
**Stop active threads & archive** stops unfinished work, cancels pending approvals
and queued messages, and archives the family. **Archive unread threads** preserves
replies in archived history. Cancel to inspect children or make eligible threads
independent before archiving again. Forks and independent threads stay separate.

If work appears stuck, **Ask the agent** can ask the agent responsible for it whether
it is finished. The question opens in that agent's conversation; review the answer,
then try archiving again. Busy agents can be reviewed directly instead. Asking
does not archive the family or authorize stopping unrelated work.

Persistent children must be made independent or have their protection removed
before the family can be archived. If stopping fails, the family remains visible;
some work may already have stopped. Undo or restoring the archived family brings
its conversations back without restarting work. Promoted conversations remain
independent.

Restoring a thread restores the conversations archived with it, without restarting
stopped work. If some linked machines could not restore their conversations, use
**Linked archive status** in the restored thread's menu to retry. Older pending
restores stay listed even if you archive the thread again. Restore the parent
before restoring its archived children. Deleting the parent deletes its subagents too.

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it.

Merging or closing a PR can settle the thread if you opened it there, checked it out there, or linked it yourself. This also applies to other PRs in the same stack. While any linked PR is open, merging or closing another PR cannot settle the thread.

An agent can also designate a PR for review when it launches a dedicated thread. That PR can settle the review thread even in a separate worktree. A fork keeps the PR link but loses the review designation. Asking for a review in an existing thread or having the agent link a PR for context doesn’t give it that designation.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy link** in the thread menu (or **Copy thread** on mobile) to force a thread link, or **Copy other → Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**). If the provider refuses a scheduled resume without giving a new reset time, T3 Code retries after 2, 5, and 15 minutes. Choose **Cancel auto-resume** or stop the thread to cancel the next retry.
- **Subagents**: Follow delegated work in the conversation or tap the agent count beside the collapsed work duration on mobile. On web and desktop, you can also use **Lineage** or the right panel's **Subagents** tab. With proactive panels enabled, the tab opens automatically when a new subagent starts. After you dismiss it, it stays closed until another subagent starts or you reopen it. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only. Message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows. [Git actions](./source-control.md#show-git-actions) is hidden by default on web and desktop.

### Ownership of agent-created threads

A thread an agent starts belongs to the thread that started it, unless you ask for
a top-level thread. By default, owned threads appear under their owner in the same
project, even across connected machines, or in a collapsed group named after their
owner in another project.

To keep an owned thread as a top-level conversation, choose **Promote** from its
sidebar menu. A launched child can be promoted while it runs. If a delegated task
still owes its result or is waiting on a PR watch or Action, wait for it to finish
or cancel it first. Choose **Return to owner** to restore its original owner and
default placement. If the owner is on another machine, the menu tells you its
state there wasn't checked.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**. Then choose **Pop out into window** from the thread's title menu, its right-click menu in the sidebar, or the command palette. You can also bind a key to `thread.popout`. The thread opens in its own window, so you can keep it on another screen while you work in the main window.

- A pop-out shows one thread with its thread details, terminal, and right panel. Files, diffs, pull requests, and commands you open or run there stay in that window. It has no thread list.
- To bring a thread back, choose **Return to main window** from the pop-out's title menu, or **Bring back here** in the main window. Closing the pop-out also returns the thread, and leaves the main window where it is. A running turn and open terminals continue.
- When you follow a link to another thread from a pop-out, its own window comes forward if it has one. Otherwise, the thread opens in the main window. A quote takes you to the quoted text in the window that shows it.
- New threads, Settings, and the command palette open in the main window. The pop-out stays open.
- A browser tab that the desktop app hosts stays in the main window. Its tab in the pop-out offers **Return to main window to view browser**. Side chats and other threads opened as right-panel tabs show again when the thread returns.
- Pop-outs close with the main window.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message or an HTML preview in the chat and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- Side chats stay in their original project. To continue in another project, choose **Fork from this response** under a reply, then move the new thread. On web and desktop, **Context from** links back to the thread that supplied the side chat's context.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.

## Reopen handoffs in LastCode

LastCode remembers links and file chips you explicitly open from chat into the right pane,
and destinations opened there by an agent. Find them under **Handoffs** in the thread menu
or the right-pane **+** menu. Each entry keeps its Markdown label and reopens in its usual
file, browser, or pull-request tab. Files opened from the Files navigator are not added.

The menus show seven entries by default. Change **Handoffs shown in menus** in
**Settings → LastCode** to show 1–50. When more entries exist, **Show all…** opens a
searchable list; the menu limit does not delete older entries.

History stays on this client and survives closing tabs or archiving threads. Known local HTML
files receive fresh preview authorization when reopened. A saved URL still needs its original
server, and moved or deleted files must be restored before they can open again.
