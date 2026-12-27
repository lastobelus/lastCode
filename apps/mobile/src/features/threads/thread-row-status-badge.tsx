import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { Platform, Pressable, Text as RNText, View } from "react-native";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { selectedThreadRowColors } from "./thread-list-row-appearance";
import type { ThreadListStatus } from "./threadList";
import type { resolveWorktreeCleanupStatus } from "./thread-status";
import { useVisibleSecondClock } from "./use-visible-second-clock";

interface StatusLabel {
  // Null when the icon and timer carry the status on their own.
  readonly label: string | Msg | null;
  readonly icon?: AppSymbolName;
  readonly className: string;
  readonly iconTintClassName?: string;
}
const STATUS_LABEL_BY_STATUS = {
  ready: undefined,
  connecting: {
    label: msg({ context: "connection status" })`Connecting`,
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  reconnecting: {
    label: msg({ context: "connection status" })`Reconnecting`,
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  offline: {
    label: msg({ context: "connection status" })`Offline`,
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  archiving: { label: msg("Archiving…"), className: "text-muted-foreground" },
  "archive-failed": { label: msg("Archive failed"), className: "text-warning-foreground" },
  "not-responding": { label: msg("Not responding"), className: "text-warning-foreground" },
  "needs-repair": { label: msg("Needs repair"), className: "text-warning-foreground" },
  approval: {
    label: msg({ context: "thread status, waiting for approval" })`Approval`,
    icon: "exclamationmark.shield.fill",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    label: msg({ context: "thread status, waiting for user input" })`Input`,
    icon: "questionmark.circle.fill",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  action: {
    label: msg({
      context: "thread status, the agent waits until the user does something outside the thread",
    })`Needs you`,
    icon: "person.crop.circle.badge.exclamationmark.fill",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    label: msg({ context: "thread status, a guest request is waiting" })`Request`,
    icon: "person.fill",
    className: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  preparing: {
    label: msg({ context: "thread status, its workspace is being set up" })`Setting up`,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  working: {
    label: msg({ context: "thread status" })`Working`,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: "circle.dashed.inset.filled",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    icon: "exclamationmark.circle.fill",
    className: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    label: msg({ context: "thread status, usage limit reached" })`Limited`,
    icon: "exclamationmark.circle.fill",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
} satisfies Record<ThreadListStatus, StatusLabel | undefined>;

const DONE_STATUS_LABEL: StatusLabel = {
  label: msg({ context: "thread status, turn finished" })`Done`,
  icon: "checkmark.circle.fill",
  className: "text-adaptive-emerald-700-300",
  iconTintClassName: "accent-adaptive-emerald-700-300",
};

export const UNREAD_STATUS_LABEL = {
  ...DONE_STATUS_LABEL,
  label: msg("Unread"),
  icon: "circle.fill",
} satisfies StatusLabel;

// DM Sans has no tabular figures, so a ticking timer in it reflows the row every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "700",
  fontVariant: ["tabular-nums"],
} as const;

function ThreadListDuration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly leadingSpace: boolean;
}) {
  const messages = useMessages();
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const active = Number.isFinite(startedAtMs);
  const shownMs = useVisibleSecondClock(active, (nowMs) =>
    active ? workingDurationShownMs(toServerClock(props.environmentId, nowMs) - startedAtMs) : 0,
  );
  if (!active) return null;
  return (
    <>
      {props.leadingSpace ? " " : null}
      <RNText style={TABULAR_DURATION_STYLE}>
        {formatWorkingDurationLabel(shownMs, messages)}
      </RNText>
    </>
  );
}

/** The status a row with `status` shows, or undefined when it shows none. */
export function threadRowStatusLabel(
  status: ThreadListStatus,
  options: { readonly goalActive: boolean; readonly unread: boolean },
): StatusLabel | undefined {
  if (status === "working" && options.goalActive) {
    return {
      ...STATUS_LABEL_BY_STATUS.working,
      label: msg({ context: "thread status, working toward a goal" })`Goal`,
    };
  }
  return STATUS_LABEL_BY_STATUS[status] ?? (options.unread ? DONE_STATUS_LABEL : undefined);
}

export type ThreadRowStatusValue =
  | { readonly kind: "woke"; readonly onDismiss: () => void }
  | {
      readonly kind: "run";
      readonly label: StatusLabel;
      readonly labelText?: string | null;
      /** When the timer after the label started, or null for no timer. */
      readonly timerStartedAt: string | null;
    };

// Android Tabler glyphs fill 20 of their 24 units. Match the iOS visible size.
const STATUS_ICON_SIZE = Platform.OS === "android" ? (13 * 24) / 20 : 13;

/** A thread row's run status, shared by the thread list and the Thread rows preview. */
export function ThreadRowStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly selected: boolean;
  readonly value: ThreadRowStatusValue;
}) {
  const gt = useGT();
  const m = useMessages();
  const { selected, value } = props;
  if (value.kind === "woke") {
    return (
      <WokeStatusBadge
        dismissLabel={gt`Dismiss Woke notification`}
        label={gt({ context: "thread came back from snooze" })`Woke`}
        selected={selected}
        onDismiss={value.onDismiss}
      />
    );
  }
  const { label } = value;
  return (
    <View className="flex-row items-center gap-1">
      {label.icon ? (
        <SymbolView
          name={label.icon}
          size={STATUS_ICON_SIZE}
          tintColorClassName={
            selected ? selectedThreadRowColors.iconTintClassName : label.iconTintClassName
          }
          type="monochrome"
          weight="semibold"
        />
      ) : null}
      <Text
        className={cn(
          "text-xs font-t3-bold",
          selected ? selectedThreadRowColors.foregroundClassName : label.className,
        )}
      >
        {value.labelText ?? (label.label === null ? null : m(label.label))}
        {value.timerStartedAt === null ? null : (
          <ThreadListDuration
            environmentId={props.environmentId}
            startedAt={value.timerStartedAt}
            leadingSpace={label.label !== null}
          />
        )}
      </Text>
    </View>
  );
}

function WokeStatusBadge({
  dismissLabel,
  label,
  selected,
  onDismiss,
}: {
  dismissLabel: string;
  label: string;
  selected: boolean;
  onDismiss: () => void;
}) {
  return (
    <Pressable
      className="-m-2.5 flex-row items-center gap-1 p-2.5"
      accessibilityRole="button"
      accessibilityLabel={dismissLabel}
      onPress={onDismiss}
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name="alarm"
        size={STATUS_ICON_SIZE}
        tintColorClassName={
          selected ? selectedThreadRowColors.iconTintClassName : "accent-adaptive-sky-600-400"
        }
        type="monochrome"
        weight="semibold"
      />
      <Text
        className={cn(
          "text-xs font-t3-bold",
          selected ? selectedThreadRowColors.foregroundClassName : "text-adaptive-sky-600-400",
        )}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function resolveThreadRowStatusEntry({
  status,
  cleanupStatus,
  isRevealUnread,
  goalActive,
  isUnread,
}: {
  status: ThreadListStatus;
  cleanupStatus: ReturnType<typeof resolveWorktreeCleanupStatus>;
  isRevealUnread: boolean;
  goalActive: boolean;
  isUnread: boolean;
}) {
  return cleanupStatus
    ? { label: cleanupStatus.label, className: cleanupStatus.textClassName }
    : isRevealUnread
      ? UNREAD_STATUS_LABEL
      : threadRowStatusLabel(status, {
          goalActive,
          unread: isUnread,
        });
}

export function renderThreadRowStatus(
  thread: EnvironmentThreadShell,
  {
    selected,
    showsWoke,
    statusEntry,
    statusLabel,
    status,
    pendingSync,
    pendingLabel,
    rowAppearance,
  }: {
    readonly selected: boolean;
    readonly showsWoke: boolean;
    readonly statusEntry: StatusLabel | undefined;
    readonly statusLabel: string | null;
    readonly status: ThreadListStatus;
    readonly pendingSync: boolean;
    readonly pendingLabel: string;
    readonly rowAppearance: { readonly tertiaryForegroundClassName: string };
  },
  handleAcknowledgeWoke: () => void,
) {
  if (pendingSync) {
    return (
      <Text
        className={cn(
          "text-xs",
          selected
            ? selectedThreadRowColors.foregroundClassName
            : rowAppearance.tertiaryForegroundClassName,
        )}
      >
        {pendingLabel}
      </Text>
    );
  }
  return showsWoke ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      value={{ kind: "woke", onDismiss: handleAcknowledgeWoke }}
    />
  ) : statusEntry ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      value={{
        kind: "run",
        label: statusEntry,
        labelText: statusLabel,
        timerStartedAt:
          status === "preparing" || status === "working"
            ? resolveThreadWorkingStartedAt(thread)
            : status === "waiting"
              ? (thread.latestRun?.completedAt ?? null)
              : null,
      }}
    />
  ) : undefined;
}
