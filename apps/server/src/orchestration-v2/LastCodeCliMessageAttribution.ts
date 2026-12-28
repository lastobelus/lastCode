import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

type MessageDispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

export function withoutClientMessageSender(command: MessageDispatch): MessageDispatch {
  const { senderThreadId: _sender, linkedSender: _linkedSender, ...message } = command;
  return message;
}

export function withCliMessageAttribution(
  command: OrchestrationV2Command,
  senderThreadId: ThreadId | null | undefined,
): OrchestrationV2Command {
  if (command.type !== "message.dispatch") return command;
  return senderThreadId == null
    ? { ...command, createdBy: "user", creationSource: "server" }
    : { ...command, createdBy: "agent", creationSource: "mcp", senderThreadId };
}
