import type { WorktreeSuspensionSummary } from "@t3tools/contracts/worktreeSuspension";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { isWithinRoot } from "./KnownWorkspaces.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import * as Registry from "./WorktreeSuspensionRegistry.ts";

const needsWorkspaceAcquisition = (summary: WorktreeSuspensionSummary | undefined) =>
  summary !== undefined && summary.state !== "active";

export const makeDeferSavedWorktreeRestore = Effect.fn("makeDeferSavedWorktreeRestore")(
  function* () {
    const path = yield* Path.Path;
    const registry = yield* Registry.WorktreeSuspensionRegistry;

    return Effect.fn("deferSavedWorktreeRestore")(function* <E, R>(
      worktreePath: string,
      summary: WorktreeSuspensionSummary | undefined,
      requiresRepair: Effect.Effect<boolean, E, R>,
      repair: Effect.Effect<void, E, R>,
    ) {
      // A ready checkout needs no repair. A saved checkout belongs to the
      // acquired turn, so the sender can get a receipt while it is restored.
      if (needsWorkspaceAcquisition(summary) || !(yield* requiresRepair)) return;
      const savedOrUnavailable = registry.list.pipe(
        Effect.map((entries) =>
          entries.some(
            (entry) =>
              !entry.detached &&
              (needsWorkspaceAcquisition(entry.summary) ||
                needsWorkspaceAcquisition(entry.pendingProjection?.next)) &&
              [entry.path, ...entry.aliases].some(
                (alias) =>
                  isWithinRoot(path, worktreePath, alias) ||
                  isWithinRoot(path, alias, worktreePath),
              ),
          ),
        ),
        // Acquisition will report an unreadable catalog without changing the checkout.
        Effect.orElseSucceed(() => true),
      );
      if (yield* savedOrUnavailable) return;
      // Recheck under the lease before making changes, in case capture started meanwhile.
      yield* withWorkspaceLease(
        worktreePath,
        Effect.flatMap(savedOrUnavailable, (saved) => (saved ? Effect.void : repair)),
      );
    });
  },
);
