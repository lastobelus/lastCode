import { readVoiceRecording } from "../../lib/voiceRecordingStore";
import type { ChatComposerProps } from "./ChatComposer.types";
import { useEffect } from "react";
import { serializeComposerImages } from "./composerImagePersistence";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  fileFitsUploadLimit,
} from "./composerAttachmentFiles";
import { releaseAttachmentUpload, startAttachmentUpload } from "../../lib/attachmentUploadQueue";

export function useComposerAttachmentUploads({
  environmentId,
  attachmentUploadsCapabilityKnown,
  supportsAttachmentUploads,
  canOperateThread,
  maxFileAttachmentBytes,
  attachmentDraftTarget,
  composerImages,
  composerFiles,
}: Pick<
  ChatComposerProps,
  | "environmentId"
  | "attachmentUploadsCapabilityKnown"
  | "supportsAttachmentUploads"
  | "canOperateThread"
  | "maxFileAttachmentBytes"
> & {
  attachmentDraftTarget: ChatComposerProps["composerDraftTarget"];
  composerImages: ComposerImageAttachment[];
  composerFiles: ComposerFileAttachment[];
}) {
  const restoreComposerDraftFileBytes = useComposerDraftStore((store) => store.restoreFileBytes);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores saved voice bytes into the draft after a reload
  useEffect(() => {
    let cancelled = false;
    for (const file of composerFiles.filter(composerFileNeedsReattach)) {
      void readVoiceRecording(file).then((recovered) => {
        if (!cancelled && recovered) {
          restoreComposerDraftFileBytes(attachmentDraftTarget, file.id, recovered);
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [attachmentDraftTarget, composerFiles, restoreComposerDraftFileBytes]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts or releases server attachment uploads as upload capability, limits and draft attachments change
  useEffect(() => {
    if (!attachmentUploadsCapabilityKnown) {
      return;
    }
    if (!supportsAttachmentUploads) {
      // Reconnect or version skew can hide upload support; retain hydrated uploads.
      for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss([
        ...composerImages,
        ...composerFiles,
      ])) {
        releaseAttachmentUpload(attachment.id);
      }
      return;
    }
    if (!canOperateThread) return;
    const fitsLimit = (file: ComposerFileAttachment) =>
      fileFitsUploadLimit(file, maxFileAttachmentBytes, environmentId);
    const invalidFiles = composerFiles.filter((file) => !fitsLimit(file));
    for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss(invalidFiles)) {
      releaseAttachmentUpload(attachment.id);
    }
    const uploadableFiles = composerFiles.filter(fitsLimit);
    const uploadableAttachments = [...composerImages, ...uploadableFiles];
    for (const attachment of uploadableAttachments) {
      if (attachment.type === "file" && composerFileNeedsReattach(attachment)) {
        continue;
      }
      startAttachmentUpload({
        environmentId,
        image: attachment,
        draftTarget: attachmentDraftTarget,
      });
    }
  }, [
    attachmentUploadsCapabilityKnown,
    attachmentDraftTarget,
    canOperateThread,
    composerFiles,
    composerImages,
    environmentId,
    maxFileAttachmentBytes,
    supportsAttachmentUploads,
  ]);
}

export function usePersistComposerImages(
  attachmentDraftTarget: ChatComposerProps["composerDraftTarget"],
  composerImages: ComposerImageAttachment[],
) {
  const clearComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.clearPersistedAttachments,
  );
  const syncComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.syncPersistedAttachments,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads draft images as data URLs and persists them to the draft store, dropping stale results on cleanup
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (composerImages.length === 0) {
        clearComposerDraftPersistedAttachments(attachmentDraftTarget);
        return;
      }
      const getPersistedAttachmentsForThread = () =>
        useComposerDraftStore.getState().getComposerDraft(attachmentDraftTarget)
          ?.persistedAttachments ?? [];
      try {
        const currentPersistedAttachments = getPersistedAttachmentsForThread();
        const serialized = await serializeComposerImages(
          composerImages,
          currentPersistedAttachments,
        );
        if (cancelled) return;
        syncComposerDraftPersistedAttachments(attachmentDraftTarget, serialized);
      } catch {
        const currentImageIds = new Set(composerImages.map((image) => image.id));
        const fallbackPersistedAttachments = getPersistedAttachmentsForThread();
        const fallbackPersistedIds: Array<string> = [];
        for (const attachment of fallbackPersistedAttachments) {
          if (currentImageIds.has(attachment.id)) {
            fallbackPersistedIds.push(attachment.id);
          }
        }
        const fallbackPersistedIdSet = new Set(fallbackPersistedIds);
        const fallbackAttachments = fallbackPersistedAttachments.filter((attachment) =>
          fallbackPersistedIdSet.has(attachment.id),
        );
        if (cancelled) return;
        syncComposerDraftPersistedAttachments(attachmentDraftTarget, fallbackAttachments);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    attachmentDraftTarget,
    clearComposerDraftPersistedAttachments,
    composerImages,
    syncComposerDraftPersistedAttachments,
  ]);
}
