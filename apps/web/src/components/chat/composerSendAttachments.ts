import { msg, type M } from "gt-react";
import { readUnavailableThreadReference } from "../../lib/composerThreadReferences";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ResponseContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { responseContextReference } from "../../lib/composerContextRecords";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import {
  readAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
} from "./composerAttachmentFiles";
import { readPreparedConnection } from "../../state/session";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";

export function readEnvironmentPresentation(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
}

export function liveAttachmentCapabilities(
  environmentId: EnvironmentId,
  files: ReadonlyArray<ComposerFileAttachment>,
  m: M,
) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
  const supportsAttachmentUploads = config !== null;
  return {
    supportsAttachmentUploads,
    fileBlockReason: fileAttachmentCapabilityBlockReason(
      {
        files,
        environmentId,
        attachmentUploadsCapabilityKnown: config !== null,
        supportsAttachmentUploads,
        ...environmentFileUploadLimit(config, readPreparedConnection(environmentId)),
      },
      m,
    ),
  };
}

// The reply leads the message, so its card sits above the text it is about. Text that
// already points at that response, from a pasted card, keeps its one reference.
export function withReplyReference(prompt: string, replyTo: ResponseContextRecord | null) {
  return replyTo && !collectInlineContextIds(prompt).includes(replyTo.contextId)
    ? `${formatInlineContextReference(responseContextReference(replyTo))} ${prompt}`
    : prompt;
}

export function startDraftAttachmentUploads(
  runtime: ComposerSendRuntime,
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
) {
  const { environmentId, composerDraftTarget } = runtime.input;
  for (const attachment of attachments) {
    const upload =
      readAttachmentUpload(attachment.id)?.status === "failed"
        ? retryAttachmentUpload
        : startAttachmentUpload;
    upload({ environmentId, image: attachment, draftTarget: composerDraftTarget });
  }
}

export function warnUnavailableThreadReference(
  environmentId: EnvironmentId,
  text: string,
  records: ReadonlyArray<ThreadContextRecord>,
  m: M,
) {
  const unavailableThread = readUnavailableThreadReference(text, records, environmentId);
  if (unavailableThread) {
    const { record: strandedThread, reason } = unavailableThread;
    const owner =
      readEnvironmentPresentation(strandedThread.environmentId)?.entry.target.label ??
      m(msg("its machine"));
    const description =
      reason === "permission-denied"
        ? m(
            msg`Check that you have read access to ${{ owner }} and to the machine you're sending to. The reference is still in your draft.`,
          )
        : reason === "unsupported"
          ? m(
              msg`Check for server updates on ${{ owner }} and the machine you're sending to. The reference is still in your draft.`,
            )
          : m(
              msg`Check the connections to ${{ owner }} and the machine you're sending to before sending. The reference is still in your draft.`,
            );
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Attached thread is unavailable")),
        description,
      }),
    );
    return true;
  }
  return false;
}
