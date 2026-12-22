import { msg } from "gt-react";
import type { presentThreadArchive } from "@t3tools/client-runtime/state/thread-archive";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "~/lib/utils";
import type { SidebarThreadStatus } from "../Sidebar.logic";

const statuses = {
  "cleanup-deleting": {
    label: msg("Deleting"),
    icon: "cleanup",
    className: "text-orange-700 dark:text-orange-300",
  },
  "cleanup-queued": {
    label: msg("Deleting (Queued)"),
    icon: "cleanup",
    className: "text-orange-700 dark:text-orange-300",
  },
  "cleanup-failed": {
    label: msg("Cleanup failed"),
    icon: "failed",
    className: "text-error-foreground",
  },
  "not-responding": {
    label: msg("Not responding"),
    icon: "failed",
    className: "text-warning-foreground",
  },
  "needs-repair": {
    label: msg("Needs repair"),
    icon: "failed",
    className: "text-warning-foreground",
  },
  approval: {
    label: msg({ context: "thread status: needs approval" })`Approval`,
    icon: "approval",
    className: "text-warning-foreground",
  },
  input: {
    label: msg({ context: "thread status: needs user input" })`Input`,
    icon: "input",
    className: "text-indigo-600 dark:text-indigo-300",
  },
  action: {
    label: msg({
      context: "thread status: the agent waits until the user does something outside the thread",
    })`Needs you`,
    icon: "action",
    className: "text-indigo-600 dark:text-indigo-300",
  },
  request: {
    label: msg({ context: "thread status: guest request" })`Request`,
    icon: "request",
    className: "text-guest-foreground",
  },
  question: {
    label: msg("Question"),
    icon: "question",
    className: "text-violet-600 dark:text-violet-300",
  },
  connecting: { label: msg("Connecting"), icon: "connection", className: "text-muted-foreground" },
  reconnecting: {
    label: msg("Reconnecting"),
    icon: "connection",
    className: "text-muted-foreground",
  },
  offline: { label: msg("Offline"), icon: "connection", className: "text-muted-foreground" },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: "waiting",
    className: "text-muted-foreground",
  },
  limited: {
    label: msg({ context: "thread status: usage limited" })`Limited`,
    icon: "failed",
    className: "text-warning-foreground",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    icon: "failed",
    className: "text-error-foreground",
  },
  preparing: null,
  working: null,
  archiving: null,
  "archive-failed": null,
  ready: null,
} as const satisfies Record<SidebarThreadStatus, unknown>;

export function sidebarRowStatusPresentation(input: {
  messages: MessageResolver;
  status: SidebarThreadStatus;
  archiveStatus: ReturnType<typeof presentThreadArchive>;
  activeGoal: boolean;
  isActive: boolean;
  isWoke: boolean;
  isUnread: boolean;
  isRevealUnread: boolean;
}) {
  const { status, archiveStatus, messages } = input;
  if (archiveStatus) {
    const failed = archiveStatus.status === "archive-failed";
    return {
      label: archiveStatus.label,
      icon: failed ? ("failed" as const) : ("waiting" as const),
      className: failed ? "text-warning" : "text-muted-foreground",
    };
  }
  const presentation = statuses[status];
  if (presentation) return { ...presentation, label: messages(presentation.label) };
  if (status === "preparing" || status === "working") {
    const label =
      status === "preparing"
        ? msg("Setting up")
        : input.activeGoal
          ? msg({ context: "thread status: working on a goal" })`Goal`
          : msg({ context: "thread status" })`Working`;
    return {
      label: messages(label),
      icon: "working" as const,
      className: cn("text-info-foreground", !input.isActive && "opacity-75"),
    };
  }
  if (input.isWoke)
    return {
      label: messages(msg({ context: "thread status: woke from snooze" })`Woke`),
      icon: "woke" as const,
      className: "text-warning-foreground",
    };
  if (input.isUnread)
    return {
      label: messages(
        input.isRevealUnread ? msg("Unread") : msg({ context: "thread status" })`Done`,
      ),
      icon: "done" as const,
      className: "text-success-foreground",
    };
  return null;
}
