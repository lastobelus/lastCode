import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import type { ChatComposerProps } from "./ChatComposer.types";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { copySnapshot } from "./copySnapshot";
import { useRightPanelStore } from "~/rightPanelStore";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { useState } from "react";
import { useGT } from "gt-react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { readComposerImageBytes } from "./composerAttachmentFiles";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import {
  releaseAttachmentUpload,
  retryAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import {
  attachmentContextRecord,
  copyableAttachmentContextRecord,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  reviewCommentContextId,
  reviewCommentContextRecord,
  terminalContextReference,
  terminalContextRecord,
} from "~/lib/composerContextRecords";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { buildAttachmentVideoPreview, buildExpandedImagePreview } from "./ExpandedImagePreview";
import { isVideoAttachment } from "../../types";
import { useStableCallback } from "../../hooks/useStableCallback";
import { isQueuedFileAttachment, isQueuedImageAttachment } from "./queuedMessageEdit";

export function useComposerMediaActions(
  {
    environmentId,
    gitCwd,
    activeProjectId,
    routeThreadRef,
    activeThread,
    canOperateThread,
    onExpandImage,
    onFileOpen,
  }: Pick<
    ChatComposerProps,
    | "environmentId"
    | "gitCwd"
    | "activeProjectId"
    | "routeThreadRef"
    | "activeThread"
    | "canOperateThread"
    | "onExpandImage"
    | "onFileOpen"
  >,
  {
    composerDraft,
    attachmentDraft,
    attachmentDraftTarget,
    activeEditingQueuedAttachments,
    uploadsByImageId,
    editingBlocked,
  }: {
    composerDraft: ComposerThreadDraftState;
    attachmentDraft: ComposerThreadDraftState;
    attachmentDraftTarget: ChatComposerProps["composerDraftTarget"];
    activeEditingQueuedAttachments: ChatComposerProps["editingQueuedAttachments"];
    uploadsByImageId: ReturnType<typeof useAttachmentUploadStore.getState>["uploadsByImageId"];
    editingBlocked: boolean;
  },
) {
  const gt = useGT();
  const {
    terminalContexts: composerTerminalContexts,
    previewAnnotations: composerPreviewAnnotations,
    reviewComments: composerReviewComments,
    environmentContexts: composerEnvironmentContexts,
  } = composerDraft;
  const {
    images: composerImages,
    files: composerFiles,
    threadContexts: composerThreadContexts,
  } = attachmentDraft;
  const replaceComposerDraftImageFile = useComposerDraftStore((store) => store.replaceImageFile);
  const buildContextClipboardFragment = (contextIds: ReadonlyArray<string>): string | null => {
    const wanted = new Set(contextIds);
    const copiedFiles = new Map<string, File>();
    for (const annotation of composerPreviewAnnotations) {
      if (
        wanted.has(previewAnnotationContextId(annotation.id)) &&
        composerImages.some((image) => image.id === annotation.id)
      ) {
        wanted.add(toKindScopedComposerContextId("image", annotation.id));
      }
    }
    const records: ComposerContextRecord[] = [
      ...composerTerminalContexts
        .filter((c) => wanted.has(terminalContextReference(c).contextId))
        .map(terminalContextRecord),
      ...composerThreadContexts.filter((record) => wanted.has(record.contextId)),
      ...composerEnvironmentContexts.filter((record) => wanted.has(record.contextId)),
      ...composerReviewComments
        .filter((c) => wanted.has(reviewCommentContextId(c.id)))
        .map(reviewCommentContextRecord),
      ...composerPreviewAnnotations
        .filter((a) => wanted.has(previewAnnotationContextId(a.id)))
        .map((annotation) =>
          previewAnnotationContextRecord(annotation, {
            screenshotContextId: composerImages.some((image) => image.id === annotation.id)
              ? annotation.id
              : undefined,
          }),
        ),
      ...[...composerImages, ...composerFiles]
        .filter((attachment) =>
          wanted.has(toKindScopedComposerContextId(attachment.type, attachment.id)),
        )
        .flatMap((attachment) => {
          const record = copyableAttachmentContextRecord(
            attachment,
            uploadsByImageId[attachment.id],
          );
          if (!record) return [];
          if (attachment.file) copiedFiles.set(record.attachmentId, attachment.file);
          return [record];
        }),
      ...(activeEditingQueuedAttachments ?? []).flatMap(({ attachment, contextIds }) => {
        if (!isQueuedImageAttachment(attachment) && !isQueuedFileAttachment(attachment)) return [];
        return (contextIds ?? [])
          .filter((contextId) => wanted.has(contextId))
          .map((contextId) =>
            attachmentContextRecord({
              attachment,
              attachmentId: attachment.id,
              contextId,
            }),
          );
      }),
    ];
    if (records.length === 0) return null;
    const fragment = encodeComposerContextFragment({
      version: 1,
      source: { environmentId, ...(activeThread ? { threadId: activeThread.id } : {}) },
      records,
    });
    if (fragment) rememberCopiedComposerAttachments(environmentId, copiedFiles);
    return fragment;
  };
  const copyComposerSnapshot = async (imageId: string) => {
    const image = composerImages.find((candidate) => candidate.id === imageId);
    if (!image) throw new Error(gt`Snapshot is no longer available.`);
    const contextId = toKindScopedComposerContextId("image", image.id);
    const fragment = buildContextClipboardFragment([contextId]);
    if (!fragment || !image.previewUrl) throw new Error(gt`The snapshot is not ready to copy.`);
    await copySnapshot(
      image.previewUrl,
      formatComposerContextReference({ kind: "image", contextId, label: image.name }),
      fragment,
    );
  };
  const copyComposerSnapshotStable = useStableCallback(copyComposerSnapshot);
  const saveComposerImageEdit = async (imageId: string, file: File) => {
    if (editingBlocked) return null;
    const prepared = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize: readResizeImageAttachments(),
    }).catch(() => null);
    if (!prepared?.ok) return null;
    await readComposerImageBytes(prepared.file);
    // The edited bytes replace the old ones under the same id, so its finished upload is stale.
    releaseAttachmentUpload(imageId);
    if (!replaceComposerDraftImageFile(attachmentDraftTarget, imageId, prepared.file)) return null;
    const stored = useComposerDraftStore
      .getState()
      .getComposerDraft(attachmentDraftTarget)
      ?.images.find((image) => image.id === imageId);
    return stored ? { src: stored.previewUrl, file: stored.file } : null;
  };
  const saveComposerImageEditStable = useStableCallback(saveComposerImageEdit);
  const buildContextClipboardFragmentStable = useStableCallback(buildContextClipboardFragment);
  const openPrLink = useOpenPrLink(routeThreadRef);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const previewFile = composerFiles.find((file) => file.id === previewFileId);
  const expandImage = useStableCallback((imageId: string) => {
    const preview =
      buildExpandedImagePreview(
        composerImages,
        imageId,
        copyComposerSnapshotStable,
        saveComposerImageEditStable,
      ) ??
      buildExpandedImagePreview(
        (activeEditingQueuedAttachments ?? []).flatMap(({ attachment, url }) =>
          isQueuedImageAttachment(attachment) && url ? [{ ...attachment, previewUrl: url }] : [],
        ),
        imageId,
      );
    if (preview) onExpandImage(preview);
  });
  const composerContextActions = {
    environmentId,
    cwd: gitCwd ?? undefined,
    projectId: activeProjectId ?? undefined,
    expandImage,
    openFile: (fileId: string) => {
      if (composerFiles.some((file) => file.id === fileId)) {
        setPreviewFileId(fileId);
        return;
      }
      const queuedFile = activeEditingQueuedAttachments?.find(
        ({ attachment }) => isQueuedFileAttachment(attachment) && attachment.id === fileId,
      )?.attachment;
      if (queuedFile && isQueuedFileAttachment(queuedFile)) onFileOpen(queuedFile);
    },
    // Without retry, a failed file's name still opens its preview.
    ...(canOperateThread
      ? {
          retryFileUpload: (fileId: string) => {
            const file = composerFiles.find((candidate) => candidate.id === fileId);
            if (!file) return;
            retryAttachmentUpload({
              environmentId,
              image: file,
              draftTarget: attachmentDraftTarget,
            });
          },
        }
      : {}),
    openMention: (path: string) => useRightPanelStore.getState().openFile(routeThreadRef, path),
    expandVideo: (fileId: string) => {
      const file = composerFiles.find((candidate) => candidate.id === fileId);
      if (file && isVideoAttachment(file)) {
        const localPreview = buildExpandedImagePreview([file], file.id);
        if (localPreview) {
          onExpandImage(localPreview);
          return;
        }
        if (file.uploadedAttachmentId === undefined || file.uploadEnvironmentId !== environmentId) {
          return;
        }
        const persistedPreview = buildAttachmentVideoPreview(environmentId, {
          type: "file",
          id: file.uploadedAttachmentId,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        });
        if (persistedPreview) onExpandImage(persistedPreview);
        return;
      }
      const queuedFile = activeEditingQueuedAttachments?.find(
        ({ attachment }) => isQueuedFileAttachment(attachment) && attachment.id === fileId,
      )?.attachment;
      if (!queuedFile || !isQueuedFileAttachment(queuedFile) || !isVideoAttachment(queuedFile)) {
        return;
      }
      const persistedPreview = buildAttachmentVideoPreview(environmentId, queuedFile);
      if (persistedPreview) onExpandImage(persistedPreview);
    },
    openPullRequest: (event: React.MouseEvent<HTMLElement>, url: string) => {
      openPrLink(event, url);
    },
  };
  return {
    composerContextActions,
    previewFile,
    setPreviewFileId,
    copyComposerSnapshotStable,
    saveComposerImageEditStable,
    buildContextClipboardFragmentStable,
  };
}
