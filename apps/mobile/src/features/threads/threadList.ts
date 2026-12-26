import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListRowItem as SharedThreadListRowItem,
  type ThreadListVariant,
  resolveThreadListRowStatus as resolveBaseThreadListRowStatus,
  resolveThreadListStatus as resolveBaseThreadListStatus,
  resolveThreadListSwipeActions as resolveDefaultThreadSwipeActions,
  type ThreadListStatus as BaseThreadListStatus,
  type ThreadListSwipeAction,
} from "@t3tools/client-runtime/state/thread-list";
import {
  resolveSnoozePresets,
  type SnoozePreset,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { mSource, msg, part as gtPart, plural, type M } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { presentThreadArchive } from "@t3tools/client-runtime/state/thread-archive";
import { threadRecoveryStatusLabel } from "@t3tools/client-runtime/state/thread-recovery";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { MenuAction } from "@react-native-menu/menu";

export type ThreadListRowItem = SharedThreadListRowItem<PendingNewTask>;

export function isThreadListRowItem(value: { readonly type: string }): value is ThreadListRowItem {
  return (
    value.type === "list-thread" ||
    value.type === "list-group" ||
    value.type === "list-pending" ||
    value.type === "list-project-folder" ||
    value.type === "list-project-folder-more" ||
    value.type === "list-working-shelf" ||
    value.type === "list-snoozed-shelf" ||
    value.type === "list-settled-shelf"
  );
}

export function resolveThreadListSnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, settings ? { presets: settings } : {}, resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

export function threadListShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListRowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListVariant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = mSource,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

export type ThreadListStatus =
  | BaseThreadListStatus
  | "archiving"
  | "archive-failed"
  | "not-responding"
  | "needs-repair";
type MobileThreadListStatusInput = Parameters<typeof resolveBaseThreadListStatus>[0] &
  Pick<EnvironmentThreadShell, "archivePending" | "recovery">;

export function resolveThreadListStatus(thread: MobileThreadListStatusInput): ThreadListStatus {
  const archive = presentThreadArchive(thread);
  if (archive) return archive.status;
  const recoveryLabel = threadRecoveryStatusLabel(thread.recovery);
  if (recoveryLabel) return recoveryLabel === "Needs repair" ? "needs-repair" : "not-responding";
  return resolveBaseThreadListStatus(thread);
}

export function resolveThreadListRowStatus(
  thread: Parameters<typeof resolveBaseThreadListRowStatus>[0] & MobileThreadListStatusInput,
): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

export type ThreadListCleanupAction = "retry-worktree-cleanup" | "keep-worktree";

/** Failed cleanup tombstones keep their recovery actions reachable. */
export function resolveThreadListCleanupActions(
  cleanup: EnvironmentThreadShell["worktreeCleanup"],
): readonly ThreadListCleanupAction[] {
  return cleanup?.status === "failed" ? ["retry-worktree-cleanup", "keep-worktree"] : [];
}

type ArchiveAttempt = Pick<
  NonNullable<EnvironmentThreadShell["archivePending"]>,
  "threadId" | "commandId" | "status"
>;

/** Bind a native menu selection to the failed attempt displayed when it opened. */
export function threadListArchiveFailureActionId(
  attempt: ArchiveAttempt,
  action: "dismiss" | "retry" = "dismiss",
) {
  return `${action}-archive-failure:${JSON.stringify([attempt.threadId, attempt.commandId])}`;
}

/** Archive stays available beside settlement; the handler reads the authoritative family. */
export function withThreadListArchiveAction(
  actions: ReadonlyArray<MenuAction>,
  input: {
    readonly archiveFamiliesSupported: boolean;
    readonly archivePending?: ArchiveAttempt | null;
  },
  resolve: M = mSource,
): MenuAction[] {
  const archive: MenuAction = {
    id:
      input.archivePending?.status === "failed"
        ? threadListArchiveFailureActionId(input.archivePending, "retry")
        : "archive",
    title: !input.archiveFamiliesSupported
      ? resolve(msg("Archive (update server first)"))
      : input.archivePending?.status === "failed"
        ? resolve(msg("Retry archive"))
        : input.archivePending?.status === "stopping"
          ? resolve(msg("Archiving…"))
          : resolve(msg({ context: "verb, thread action" })`Archive`),
    image: "archivebox",
    attributes: {
      disabled: !input.archiveFamiliesSupported || input.archivePending?.status === "stopping",
    },
  };
  const archiveActions = [
    archive,
    ...(input.archivePending?.status === "failed"
      ? [
          {
            id: threadListArchiveFailureActionId(input.archivePending),
            title: resolve(msg("Dismiss archive failure")),
            image: "xmark.circle",
            attributes: { disabled: !input.archiveFamiliesSupported },
          },
        ]
      : []),
  ];
  if (actions.some((action) => action.id === "archive"))
    return actions.flatMap((action) => (action.id === "archive" ? archiveActions : [action]));
  const deleteIndex = actions.findIndex((action) => action.id === "delete");
  const insertionIndex = deleteIndex < 0 ? actions.length : deleteIndex;
  return [...actions.slice(0, insertionIndex), ...archiveActions, ...actions.slice(insertionIndex)];
}

export function resolveThreadListSwipeActions(input: {
  readonly variant: ThreadListVariant;
  readonly settlementSupported: boolean;
  readonly archiveFamiliesSupported: boolean;
  readonly persistent: boolean;
  readonly archivePendingStatus?: "stopping" | "failed";
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListSwipeAction, "snooze">;
  readonly secondary: "snooze" | "archive" | null;
} {
  const canArchive =
    input.archiveFamiliesSupported &&
    !input.persistent &&
    input.archivePendingStatus !== "stopping";
  const { primary, secondary } = resolveDefaultThreadSwipeActions(input);
  return {
    primary,
    secondary: secondary ?? (primary !== "archive" && canArchive ? "archive" : null),
  };
}
