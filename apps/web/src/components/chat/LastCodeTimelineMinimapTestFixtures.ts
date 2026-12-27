import { MessageId } from "@t3tools/contracts/baseSchemas";

export function ordinaryMinimapMessage(id: string) {
  return {
    id,
    messageId: MessageId.make(id),
    isIncoming: false,
    summaryPending: false,
    isSummary: false,
    isShortOriginal: false,
  };
}

export const minimapWithoutAnnotations = {
  annotation: null,
  threadRef: null,
  markdownCwd: undefined,
  onAnnotationEdit: undefined,
  onAnnotationBodyChange: undefined,
  onAnnotationResolve: undefined,
  onAnnotationReopen: undefined,
};
