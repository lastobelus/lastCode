import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

export class RepairThreadNotLoadedError extends Schema.TaggedError<RepairThreadNotLoadedError>()(
  "RepairThreadNotLoadedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The repair thread was created, but its details have not arrived yet. Open the repair thread again once this environment reconnects.";
  }
}

/** A launch receipt can arrive before the shell stream; routes require the shell to exist. */
export function awaitThreadShell(
  registry: AtomRegistry.AtomRegistry,
  snapshot: Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  threadId: ThreadId,
) {
  return AtomRegistry.toStream(registry, snapshot).pipe(
    Stream.filter(
      (value) =>
        value?.threads.some((thread) => thread.id === threadId && thread.deletedAt === null) ===
        true,
    ),
    Stream.runHead,
    Effect.timeoutOption("10 seconds"),
    Effect.map(Option.flatten),
    Effect.flatMap(
      Option.match({
        onSome: () => Effect.void,
        onNone: () => Effect.fail(new RepairThreadNotLoadedError({ threadId })),
      }),
    ),
  );
}
