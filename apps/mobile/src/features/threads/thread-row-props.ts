import type { ThreadRowProviderInstance } from "./thread-provider-instance";
import type { ThreadGroupRow } from "@t3tools/client-runtime/state/thread-groups";
import type {
  ThreadListVariant,
  ThreadSwipePreferences,
} from "@t3tools/client-runtime/state/thread-list";
import type { ThreadMoveDestination } from "./threadOrder";
import { sameProjects } from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { type SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { type ComponentProps } from "react";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import type { ThreadListProvider } from "../../state/thread-list-environments";
import { type ThreadPrPresentation } from "../../state/thread-pr-presentation";
import type { ThreadSwipeable } from "../home/thread-swipe-actions";
import { type SidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";

export type ThreadRowProps = {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row under its group's heading: the connector ends here. */
  readonly groupEnd?: boolean | undefined;
  /** The group holds the selected thread, which brightens its connector. */
  readonly groupActive?: boolean | undefined;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly hasQueuedMessages?: boolean;
  readonly snoozed?: boolean;
  readonly pinned?: boolean;
  readonly wokeAt: string | null;
  readonly snoozeWakeLabelText?: string;
  readonly timeLabel: string;
  /** The list's minute when this row last rendered; the row resolves later minutes itself. */
  readonly snoozePresetMinute: string | undefined;
  /** The thread's machine snooze presets resolved at `snoozePresetMinute`. */
  readonly resolvedSnoozePresets: ReadonlyArray<SnoozePreset> | undefined;
  readonly project: EnvironmentProject | null;
  readonly projectDisplayName: string | null;
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  readonly providerInstance: ThreadRowProviderInstance | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly rowLayout: SidebarRowLayout;
  readonly threadSwipes?: ThreadSwipePreferences;
  readonly pane?: "screen" | "sidebar";
  readonly showTrailingDivider?: boolean;
  readonly selectionMode?: boolean;
  readonly multiSelected?: boolean;
  readonly onStartMultiSelect?: (thread: EnvironmentThreadShell) => void;
  readonly onToggleMultiSelect?: (thread: EnvironmentThreadShell) => void;
  readonly selected?: boolean;
  readonly fullSwipeWidth?: number;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSnoozeThread: (thread: EnvironmentThreadShell, snoozedUntil: string) => void;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => void;
  readonly onSetThreadAutoSettle: (thread: EnvironmentThreadShell, enabled: boolean) => void;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly canOperateThread: boolean;
  readonly triageOnly: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveThreads: boolean;
  readonly canGroupThreads?: boolean;
  readonly threadGroups?: ReadonlyArray<ThreadGroup>;
  /** False on servers that predate thread.persistence.set. */
  readonly persistenceSupported?: boolean;
  /** Server supports reordering this card's section. */
  readonly reorderSupported?: boolean;
  readonly onMoveThread?: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => void;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  /** A sample row in the layout editor. */
  readonly preview?: boolean;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
};

// Fallback lists are rebuilt whenever any project changes; their projects are not.
export function rowPropsEqual<
  TProps extends { readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined },
>(left: TProps, right: TProps) {
  const keys = Object.keys(left) as Array<keyof TProps>;
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        (key === "projectIconFallbacks"
          ? sameProjects(left.projectIconFallbacks, right.projectIconFallbacks)
          : Object.is(left[key], right[key])),
    )
  );
}
