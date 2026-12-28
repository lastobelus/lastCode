import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { terminalContextReference, reviewCommentContextId } from "../../lib/composerContextRecords";
import type { ChatComposerProps } from "./ChatComposer.types";
import {
  reconcileAttachmentContextReferences,
  type RetainedContextPayloads,
} from "./composerContextUndo";
import { diffComposerContextReferences } from "./diffComposerContextReferences";

interface DraftContexts {
  composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  attachmentDraftTarget: ChatComposerProps["composerDraftTarget"];
  composerDraft: ComposerThreadDraftState;
  attachmentDraft: ComposerThreadDraftState;
  retained: RetainedContextPayloads;
  queued: ChatComposerProps["editingQueuedAttachments"];
  removed: ChatComposerProps["removedEditingQueuedAttachments"];
  onRemoveEditingQueuedAttachment: ChatComposerProps["onRemoveEditingQueuedAttachment"];
  onRestoreEditingQueuedAttachment: ChatComposerProps["onRestoreEditingQueuedAttachment"];
}

function syncRecordList<T>(
  referenced: ReadonlySet<string>,
  live: T[],
  options: {
    retained: Map<string, T>;
    idOf: (record: T) => string;
    set: (records: T[]) => void;
  },
) {
  const { kept, removed, restored } = diffComposerContextReferences(referenced, live, options);
  for (const record of removed) options.retained.set(options.idOf(record), record);
  if (removed.length || restored.length) options.set([...kept, ...restored]);
}

function syncRecordContexts(input: DraftContexts, referenced: ReadonlySet<string>) {
  const { composerDraftTarget, composerDraft, attachmentDraft, retained } = input;
  const store = useComposerDraftStore.getState();
  syncRecordList(referenced, composerDraft.terminalContexts, {
    idOf: (context) => terminalContextReference(context).contextId,
    retained: retained.terminals,
    set: (records) => store.setTerminalContexts(composerDraftTarget, records),
  });
  syncRecordList(referenced, attachmentDraft.threadContexts, {
    idOf: (record) => record.contextId,
    retained: retained.threads,
    set: (records) => store.setThreadContexts(composerDraftTarget, records),
  });
  syncRecordList(referenced, composerDraft.environmentContexts, {
    idOf: (record) => record.contextId,
    retained: retained.environments,
    set: (records) => store.setEnvironmentContexts(composerDraftTarget, records),
  });
  const comments = diffComposerContextReferences(referenced, composerDraft.reviewComments, {
    idOf: (comment) => reviewCommentContextId(comment.id),
    retained: retained.reviewComments,
  });
  for (const comment of comments.removed) {
    retained.reviewComments.set(reviewCommentContextId(comment.id), comment);
    store.removeReviewComment(composerDraftTarget, comment.id);
  }
  for (const comment of comments.restored)
    store.addReviewComment(composerDraftTarget, comment, { appendReference: false });
}

export function syncComposerPromptContexts(
  input: DraftContexts,
  contextIds: string[],
  fromHistory: boolean,
) {
  const referenced = new Set(contextIds);
  syncRecordContexts(input, referenced);
  const {
    composerDraftTarget,
    attachmentDraftTarget,
    onRemoveEditingQueuedAttachment,
    onRestoreEditingQueuedAttachment,
  } = input;
  const store = useComposerDraftStore.getState();
  const attachmentChanges = reconcileAttachmentContextReferences({
    referencedContextIds: referenced,
    files: input.attachmentDraft.files,
    queuedAttachments: (input.queued ?? []).map(({ attachment, contextIds }) => ({
      attachment,
      contextIds: contextIds ?? [],
    })),
    removedQueuedAttachments: input.removed ?? [],
    fromHistory,
    images: input.attachmentDraft.images,
    previewAnnotations: input.composerDraft.previewAnnotations,
    retained: input.retained,
  });
  for (const annotationId of attachmentChanges.annotationIdsToRemove) {
    store.removePreviewAnnotation(composerDraftTarget, annotationId);
  }
  for (const restored of attachmentChanges.annotationsToRestore) {
    if (restored.image) store.addImages(attachmentDraftTarget, [restored.image]);
    store.addPreviewAnnotation(composerDraftTarget, restored.annotation, {
      appendReference: false,
    });
  }
  for (const fileId of attachmentChanges.filesToRemove) {
    store.removeFile(attachmentDraftTarget, fileId);
  }
  if (attachmentChanges.filesToRestore.length > 0) {
    store.addFiles(attachmentDraftTarget, attachmentChanges.filesToRestore);
  }
  for (const attachmentId of attachmentChanges.queuedAttachmentIdsToRemove) {
    onRemoveEditingQueuedAttachment(attachmentId);
  }
  for (const attachment of attachmentChanges.queuedAttachmentsToRestore) {
    onRestoreEditingQueuedAttachment?.(attachment);
  }
}
