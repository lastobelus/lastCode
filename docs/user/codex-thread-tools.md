# Codex thread tools

On supported hosts, LastCode adds `lastcode-thread` to the `PATH` of Codex sessions it starts.
The command identifies the current LastCode thread, reads thread history, and sends a
message to a live thread owned by the selected LastCode environment:

```sh
lastcode-thread current --json
lastcode-thread list --json
lastcode-thread read <thread-id-or-unique-prefix> --turn-limit 5 --json
lastcode-thread send <thread-id-or-unique-prefix> --message <text> --json
lastcode-thread send <thread-id-or-unique-prefix> --message <text> --wait --timeout '10 minutes' --json
lastcode-thread wait '<compact-json-wait-handle>' --timeout '10 minutes' --json
```

Thread IDs are resolved locally. `read` and `send --message` try a prefix only when the
identifier has no exact thread record. A prefix must identify exactly one active thread.
Ambiguous resolution includes a small sorted candidate list and reports when additional
matches were omitted.

`list` returns at most the 50 most recently updated active threads, with thread ID as
a deterministic tie-breaker. When more exist, its JSON includes `threadsTruncated: true`
and `originalThreadCount`.

`read` accepts an archived thread's exact ID. It returns the usual thread data with
`"kind": "read"` and a top-level `"archived": true`. Active reads omit the `archived` field.
A deleted ID or an identifier with no match returns `"kind": "not-found"`.

`read` bounds recent message text and activity summaries to one 64,000-character output
budget and caps activity records. Unresolved approval and user-input requests are retained,
with remaining activity slots filled by the newest activity. Its JSON reports when text or
activity counts were truncated.

`send` requires the owning LastCode server to be running and never mutates an offline database.
It uses the target thread's current runtime and interaction settings. A successful response is
`{"kind":"accepted","environmentId":"...","threadId":"...","messageId":"..."}`: this
confirms that LastCode persisted the request, not that the provider finished it. Blank or
oversized messages, missing, archived, or ambiguous targets, authorization failures, and rejected dispatches
fail without reporting acceptance.

When a Codex, Claude, Pi, or ACP agent sends from its shell to the same LastCode installation,
the message appears as an agent card, even when the agent sends to its own thread. The card
links to the sender thread and shows its current status. Sends from interactive terminals,
across installations, or from providers without this support appear as user messages and count
as human input for family archive.

Add `--wait` when the caller needs the exact resulting turn rather than dispatch acceptance.
An agent cannot use `send --wait` on its own thread because that queued turn cannot begin
until the current command returns. Use plain `send` for a self-directed follow-up.
LastCode emits one `LASTCODE_WAIT_HANDLE=<compact-json>` recovery line on stderr before the
long wait, then prints one final JSON result on stdout. A completed result includes the exact
turn ID and a response bounded to 64,000 characters. Timeouts do not interrupt the target;
their nested `waitHandle` can be passed back to `lastcode-thread wait`. A
`transport-unknown` or `dispatch-unknown` result also preserves that handle without claiming
whether the request completed or, for dispatch, whether acceptance was observed. Plain `send`
does not create wait state and its accepted JSON cannot be used as a wait handle.

Messages normally queue behind an active turn. Add `--steer-native` to ask an already
running agent to cooperate immediately, for example to finish its current operation and
pause safely. LastCode rejects the request if the active run changes, its provider cannot
steer without interrupting tools, or the thread is idle. It never substitutes a queued
turn or an interruption. This option uses the running turn's existing model and settings.

With `--steer-native --wait`, the result follows that running turn, which can finish before
receiving the request. A completed result alone does not prove cooperation. Require a
unique acknowledgement in its response and verify the thread is idle before taking an
action that depends on a safe pause. Timeouts leave the agent running.

The bundled thread command is currently available on POSIX Node hosts and packaged macOS.
Windows and packaged Linux AppImage Codex sessions still receive LastCode thread and home
identity, but do not receive a `lastcode-thread` launcher. Windows has no POSIX launcher;
AppImage executable and resource paths are transient mount paths.

To inspect a different host, first choose that host with an existing SSH alias and invoke the
wrapper stored in its LastCode home:

```sh
ssh <host> ~/.lastcode/userdata/bin/lastcode-thread list --json
ssh <host> ~/.lastcode/userdata/bin/lastcode-thread read <thread-id> --json
ssh <host> ~/.lastcode/userdata/bin/lastcode-thread send <thread-id> --message <text> --json
ssh <host> ~/.lastcode/userdata/bin/lastcode-thread wait '<compact-json-wait-handle>' --json
```

`~/.lastcode` is the default home. If that host uses a custom LastCode home, use its explicit
`userdata/bin/lastcode-thread` path. LastCode does not discover hosts or read SSH configuration.
