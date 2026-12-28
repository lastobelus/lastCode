import {
  isCompactionCommandMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { resolveUserMessagePresentation } from "./userMessage.ts";

type UserMessageItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

export function isLastUserMessageCandidate(item: UserMessageItem): boolean {
  if (
    item.createdBy !== "user" ||
    item.idleCompaction !== undefined ||
    (item.inputIntent === "queued_turn" &&
      (item.status === "pending" || item.status === "cancelled"))
  ) {
    return false;
  }
  const message = { ...item, id: item.messageId, role: "user" };
  return (
    !isCompactionCommandMessage(message) &&
    resolveUserMessagePresentation(message).attribution === null
  );
}
