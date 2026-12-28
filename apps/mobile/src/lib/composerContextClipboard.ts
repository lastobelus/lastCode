import { requireNativeModule } from "expo";
import { getMessages, msg } from "gt-react-native";
import { translatableError } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import {
  type ComposerContextRecord,
  COMPOSER_CONTEXT_MAX_RECORDS,
} from "@t3tools/contracts/composerContext";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  decodeComposerContextClipboardHtml,
  decodeComposerContextFragment,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { threadLinkContextReferences } from "@t3tools/shared/composerContextReferences";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import * as Option from "effect/Option";
import { appAtomRegistry } from "../state/atom-registry";
import { assetEnvironment } from "../state/assets";
import { environmentSession } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import { workspaceConnections } from "../state/workspace";
import { downloadAttachmentForPreview } from "./attachmentDownload";
import { notifyClipboardWriteStart } from "./clipboardWriteObserver";
import {
  persistComposerAttachmentFile,
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "./composerImages";
import { referencedComposerContext, reidentifyComposerContext } from "./composerContext";
import { uuidv4 } from "./uuid";
import {
  findLocalComposerClipboardAttachment,
  waitForComposerDraftsLoaded,
} from "../state/use-composer-drafts";
import { loadLocalAttachmentPreview } from "./localAttachmentPreview";

export interface NativeContextClipboard {
  readonly text: string;
  readonly fragment: string;
  readonly html: string;
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Context import cancelled");
}

const nativeClipboard = () =>
  requireNativeModule<{
    writeContextClipboard: (text: string, fragment: string) => Promise<void>;
    attachContextClipboard?: (
      text: string,
      fragment: string,
      expectedText?: string,
    ) => Promise<void>;
  }>("T3ComposerEditor");

export function writeComposerContextClipboard(
  text: string,
  fragment: ComposerContextClipboardFragment,
): Promise<void> {
  notifyClipboardWriteStart();
  const encoded = encodeComposerContextFragment(fragment);
  if (!encoded)
    return Promise.reject(
      translatableError(msg("This context selection is too large to copy. Select fewer items.")),
    );
  return nativeClipboard().writeContextClipboard(text, encoded);
}

/** Attaches context metadata to the current clipboard entry while preserving rich representations. */
export function attachComposerContextClipboard(
  text: string,
  fragment: ComposerContextClipboardFragment,
  expectedText?: string,
): Promise<void> {
  notifyClipboardWriteStart();
  const encoded = encodeComposerContextFragment(fragment);
  if (!encoded)
    return Promise.reject(
      translatableError(msg("This context selection is too large to copy. Select fewer items.")),
    );
  const clipboard = nativeClipboard();
  if (clipboard.attachContextClipboard) {
    return clipboard.attachContextClipboard(text, encoded, expectedText ?? text);
  }
  return clipboard.writeContextClipboard(text, encoded);
}

export async function importComposerContextClipboard(
  input: NativeContextClipboard,
  existingCount: number,
  signal: AbortSignal,
  existingContextCount = 0,
  destinationEnvironmentId?: EnvironmentId,
  /** Server attachments the destination already sends, such as a queued edit's own files. */
  sentAttachmentIds: ReadonlySet<string> = new Set(),
) {
  const m = await getMessages();
  const copied =
    decodeComposerContextFragment(input.fragment) ?? decodeComposerContextClipboardHtml(input.html);
  const threads = threadLinkContextReferences(
    input.text,
    copied?.records ?? [],
    (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))?.title,
  );
  const source =
    copied?.source ??
    (threads.records[0] ? { environmentId: threads.records[0].environmentId } : null);
  if (!source) return null;
  const fragment = {
    source,
    records: [
      ...(copied?.records ?? []).filter((record) =>
        threads.records.every((thread) => thread.contextId !== record.contextId),
      ),
      ...threads.records,
    ],
  };
  const selected = referencedComposerContext(threads.text, {
    version: 1,
    records: fragment.records,
  });
  const imported = reidentifyComposerContext(threads.text, selected?.records ?? [], uuidv4);
  // Keep scoped thread references through clipboard import. A missing route is
  // recoverable and must not silently erase the user's draft context.
  const retained = imported.context.records;
  if (existingContextCount + retained.length > COMPOSER_CONTEXT_MAX_RECORDS)
    throw new Error(m(msg("Remove some context items from the draft before pasting more.")));
  const attachments: DraftComposerAttachment[] = [];
  const records: ComposerContextRecord[] = [];
  const failures: string[] = [];
  try {
    for (const record of retained) {
      checkAborted(signal);
      if (
        !("attachmentId" in record) ||
        (fragment.source.environmentId === destinationEnvironmentId &&
          sentAttachmentIds.has(record.attachmentId))
      ) {
        records.push(record);
        continue;
      }
      try {
        if (existingCount + attachments.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS)
          throw new Error(m(msg("Attachment limit reached")));
        const file = await importAttachment(record, fragment.source.environmentId, signal);
        attachments.push(file);
        records.push({ ...record, attachmentId: file.id });
      } catch (error) {
        if (signal.aborted) throw error;
        failures.push(record.name);
      }
    }
    // The last copy can be cancelled after its own check; a cancelled import must not return files nobody will release.
    checkAborted(signal);
    return {
      text: imported.text,
      context: { version: 1 as const, records },
      attachments,
      failures,
      skippedThreads: [],
    };
  } catch (error) {
    await Promise.all(
      attachments.map((attachment) =>
        attachment.fileUri
          ? removePersistedComposerAttachmentFile(attachment.fileUri)
          : Promise.resolve(),
      ),
    );
    throw error;
  }
}

async function importAttachment(
  record: Extract<ComposerContextRecord, { attachmentId: string }>,
  environmentId: EnvironmentId,
  signal: AbortSignal,
): Promise<DraftComposerAttachment> {
  const m = await getMessages();
  await waitForComposerDraftsLoaded();
  checkAborted(signal);
  const local = findLocalComposerClipboardAttachment(
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .map((environment) => environment.environmentId),
    environmentId,
    record.attachmentId,
  );
  if (local) {
    if (!local.fileUri && local.type === "image" && local.dataUrl)
      return {
        ...local,
        id: uuidv4(),
        uploadedAttachmentId: undefined,
        uploadEnvironmentId: undefined,
      };
    if (local.fileUri) {
      const preview = await loadLocalAttachmentPreview(
        { ...local, fileUri: local.fileUri },
        signal,
      );
      if (!preview) throw new Error("Context import cancelled");
      try {
        return await persistImportedAttachment(record, preview.uri, signal);
      } finally {
        preview.dispose();
      }
    }
  }
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (Option.isNone(connection)) throw new Error(m(msg("Reconnect to the source environment")));
  const result = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({
      environmentId,
      input: {
        resource: { _tag: "attachment", attachmentId: record.attachmentId, fileName: record.name },
      },
    }),
    { refresh: true, reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  checkAborted(signal);
  const url = resolveAssetUrl(connection.value.httpBaseUrl, result.value.relativeUrl);
  if (!url) throw new Error(m(msg("Attachment URL unavailable")));
  const temporary = await downloadAttachmentForPreview({
    attachment: { name: record.name, mimeType: record.mimeType },
    url,
    signal,
  });
  if (!temporary) throw new Error("Attachment import cancelled");
  try {
    return await persistImportedAttachment(record, temporary.uri, signal);
  } finally {
    temporary.dispose();
  }
}

async function persistImportedAttachment(
  record: Extract<ComposerContextRecord, { attachmentId: string }>,
  uri: string,
  signal: AbortSignal,
): Promise<DraftComposerAttachment> {
  const fileUri = await persistComposerAttachmentFile(
    uri,
    record.name,
    record.kind === "image"
      ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      : PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  if (signal.aborted) {
    await removePersistedComposerAttachmentFile(fileUri);
    checkAborted(signal);
  }
  const { File } = await import("expo-file-system");
  const common = {
    id: uuidv4(),
    fileUri,
    name: record.name,
    mimeType: record.mimeType,
    sizeBytes: new File(fileUri).size,
  };
  return record.kind === "image"
    ? {
        ...common,
        type: "image",
        previewUri: fileUri,
        ...(record.source ? { source: record.source } : {}),
      }
    : { ...common, type: "file" };
}
