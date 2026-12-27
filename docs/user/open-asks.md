# Open asks

When an agent needs a decision or an action from you, it can record it as an ask. Open asks appear above the composer in the thread where they started, so the agent does not have to repeat them in every report. It mentions an ask again when the ask changes or becomes something you can act on.

## Get started

Open asks are always on. Two optional steps make them more useful:

1. [Add a reporting rule](#add-a-reporting-rule) to your agent instructions.
2. Turn on the [LastCode sidebar](./thread-sidebar.md#choose-the-lastcode-sidebar) to see which threads have asks ready for you.

Then work as usual. When an ask appears above the composer, open it, read what the agent needs, and reply.

### Add a reporting rule

Open asks work best when every report ends with a short labelled list of what the agent needs from you. Add a rule like this to the instructions your agent reads, such as `AGENTS.md`, or `CLAUDE.md` for Claude Code. Put it in your project's file, or in your personal one to cover every project.

```md
## Reporting

End every status report with a line that starts with `**In short:**` and says where
things stand. Below it, number the decisions and actions I owe you, one line each.
List an ask that is already in the open asks when it is new, has changed, or has
become something I can act on.
```

Change the label and wording to suit you. Keep the bold label or heading, with the list below it, so T3 Code can find requests the agent repeats without recording them.

## Reply to an ask

Open an ask to read its details and reply with the composer. The details stay open while you type. Select **Reply** to focus the composer. To send an unrelated message, close the ask with its row, either close button, or Escape.

Use **Yes** or **No** to send that answer and keep any draft or attachments. The reply waits in the queue while the agent is still working.

The details show what the ask is waiting for and what your reply lets the agent do next, when the agent has recorded that information. An ask opened by the agent shows its opening turn. An automatically detected ask shows an earlier turn that mentions it.

An open ask follows the latest version until the draft has content. If the ask changes or closes after that, the composer warns you before sending. Send again to reply to the version you opened, or reopen a current ask to reply to the latest version.

Start your message with `/btw` or `/side` to ask about the open ask in a side chat. The side chat gets the ask’s details and the parent ask stays open for your reply.

## Close an ask

**I’ve handled this** marks an unlinked ask complete. If the agent marked it as blocking, this also sends the agent a short message. **Dismiss ask** closes it without messaging the agent. **Undo** reopens it from the strip or from **History**.

## Answer another thread’s request

An ask can link to a pending request in another thread. The row shows the thread and request status. When your connection can answer an approval, use its buttons right in the row. Open the linked thread for other kinds of requests or when the row has no buttons.

A confirmed answer closes the ask and records the decision in History. If several requests are linked, the ask closes when all are answered. A declined approval counts as an answer. An expired, cancelled, or unavailable request leaves the ask open. If the ask is blocking, the agent receives a message with the confirmed result. For OpenCode and Pi, the ask stays open after an answer until the agent resolves it.

## Find asks in other threads

In the [LastCode sidebar](./thread-sidebar.md#choose-the-lastcode-sidebar), a badge on each thread counts the asks ready for you. Use **Ready asks** at the top of the sidebar to show only those threads. Hover over a thread to see its asks. You can answer many of them there, with **Yes** and **No** or a linked approval’s own buttons. Select **Open** to go to an ask in its thread, then **Reply** to answer it with the composer.

## Asks T3 Code drafts for you

If an agent repeats the same request in two reports in a row without you replying in between, T3 Code adds it as a draft ask, and the agent keeps, rewrites or drops it. T3 Code looks for repeats in the list under the last heading or bold lead-in of each report, so this works in threads whose reports follow a [reporting rule](#add-a-reporting-rule).

## On mobile

Tap the count above the composer to read the asks, their exchanges, and any linked request status. Use the web or desktop app to reply or close an ask.
