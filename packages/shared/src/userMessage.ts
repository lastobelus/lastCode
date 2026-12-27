import { OPEN_DOCKET_NOTICE_ID_PREFIX } from "@t3tools/contracts/lastcodeOpenDocket";
import type { GuestMessageAttribution } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";

const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\]\r?\n\r?\n/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;

/**
 * Text and sender label for a user-role message. Older scheduled messages
 * stored their attribution in the prompt itself.
 */
export function resolveUserMessagePresentation(message: {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly notification?: unknown;
  readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
}): {
  readonly text: string;
  /** Who sent a user-role message the user did not type. */
  readonly attribution: "automation" | "agent" | "t3code" | "guest" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  /** Set when `attribution` is "guest". */
  readonly guestName?: string;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
  }
  // The stored text names the guest for the agent; people see the guest's own words.
  const guest = message.context?.guest;
  if (guest !== undefined) {
    return {
      text: guest.text,
      attribution: "guest",
      scheduledTaskId: undefined,
      guestName: guest.name,
    };
  }
  if (
    message.createdBy === "system" &&
    message.creationSource === "server" &&
    message.id?.startsWith(OPEN_DOCKET_NOTICE_ID_PREFIX)
  ) {
    return { text: message.text, attribution: "t3code", scheduledTaskId: undefined };
  }
  if (message.scheduledTaskId !== undefined) {
    return {
      text: message.text,
      attribution: "automation",
      scheduledTaskId: message.scheduledTaskId,
    };
  }
  const legacyPrefix = LEGACY_AUTOMATION_PREFIX.exec(message.text);
  const legacyTaskId = legacyPrefix
    ? LEGACY_AUTOMATION_MESSAGE_ID.exec(message.id ?? "")?.[1]
    : undefined;
  if (legacyPrefix !== null && (legacyTaskId !== undefined || message.createdBy === "agent")) {
    return {
      text: message.text.slice(legacyPrefix[0].length),
      attribution: "automation",
      scheduledTaskId: legacyTaskId === undefined ? undefined : ScheduledTaskId.make(legacyTaskId),
    };
  }
  return {
    text: message.text,
    // Restart continuations were sent as the agent before they became notices.
    attribution:
      message.createdBy !== "agent"
        ? null
        : message.creationSource === "server"
          ? "t3code"
          : "agent",
    scheduledTaskId: undefined,
  };
}

/** Only persisted sender/schedule attribution identifies an incoming message. */
export function isIncomingUserMessage(
  message: Parameters<typeof resolveUserMessagePresentation>[0],
) {
  return (
    message.role === "user" &&
    message.notification === undefined &&
    (message.createdBy === "agent" ||
      resolveUserMessagePresentation(message).attribution === "automation")
  );
}

export function isShortIncomingMessage(text: string) {
  return text.length <= 90 && !/[\r\n]/u.test(text);
}
