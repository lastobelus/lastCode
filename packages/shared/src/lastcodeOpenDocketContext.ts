import type { ResponseContextRecord } from "@t3tools/contracts/composerContext";

export function formatOpenDocketResponse(record: Extract<ResponseContextRecord, { ask: unknown }>) {
  const { askId, askVersion, environmentId, threadId, question } = record.ask;
  const ask = { askId, askVersion, environmentId, threadId, title: record.label };
  if (question !== undefined) {
    return `The owner has a question about an ask from the parent thread: ${JSON.stringify({ ...ask, detail: question.detail, detailVersion: question.detailVersion })}. Answer the question here. Don't update or resolve the ask. The owner will reply to it in the parent thread.`;
  }
  return `The owner is replying to this ask as they saw it: ${JSON.stringify(ask)}. If the ask has changed since that askVersion in a way that affects their reply, tell them what changed before acting on it. Then update or resolve the ask as their reply requires.`;
}
