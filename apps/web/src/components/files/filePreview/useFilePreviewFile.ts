import { useAtomMount } from "@effect/atom-react";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  binaryPreviewKind,
  isWorkspaceAudioPreviewPath,
  isWorkspaceFontPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceVideoPreviewPath,
  officePreviewKind,
} from "@t3tools/shared/filePreview";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isHostPath } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import type { MessageResolver } from "~/i18n/messages";
import { isBrowserPreviewFile } from "~/browser/openFileInPreview";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentScope } from "~/state/session";
import { browserCanPlayAudio } from "../AudioPreview";
import { isPdfPreviewFile } from "../BrowserDocumentFrame";
import { retainedBreadcrumbTrail } from "../filePath";
import { resolveFilePreviewPath } from "../filePreviewMode";
import { getProjectFileQueryAtom, useProjectFileQuery } from "../projectFilesQueryState";
import type { FilePreviewPanelProps } from "./types";

const NO_FILE_REVISION_ATOM = Atom.make(null);

function isDocumentPath(relativePath: string, unsupportedAudio: boolean) {
  return (
    unsupportedAudio ||
    binaryPreviewKind({ name: relativePath }) !== null ||
    officePreviewKind({ name: relativePath }) !== null ||
    isWorkspaceFontPreviewPath(relativePath)
  );
}

function classifyFile(relativePath: string | null) {
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isNonVideo = relativePath !== null && !isVideo;
  const isAudioPath = isNonVideo && isWorkspaceAudioPreviewPath(relativePath);
  const isAudio = isAudioPath && browserCanPlayAudio({ name: relativePath });
  const isImage = isNonVideo && isWorkspaceImagePreviewPath(relativePath);
  const isPdf = relativePath !== null && isPdfPreviewFile(relativePath);
  return {
    isVideo,
    isAudio,
    isImage,
    isMedia: isImage || isVideo || isAudio,
    isPdf,
    isDocument: relativePath !== null && isDocumentPath(relativePath, isAudioPath && !isAudio),
    isHtml: relativePath !== null && !isPdf && isBrowserPreviewFile(relativePath),
  };
}

function resolvePanelPaths(
  relativePath: string | null,
  cwd: string,
  folderTrail: string | undefined,
  attachmentOpen: boolean,
  isFolder: boolean,
) {
  const isHostFile = attachmentOpen || (relativePath !== null && isHostPath(relativePath));
  const breadcrumbPath = attachmentOpen
    ? null
    : (relativePath ?? (folderTrail === undefined ? null : ""));
  const breadcrumbTrail =
    breadcrumbPath === null ? null : retainedBreadcrumbTrail(folderTrail, breadcrumbPath);
  const absolutePath =
    breadcrumbPath === ""
      ? cwd
      : relativePath && !attachmentOpen
        ? resolvePathLinkTarget(relativePath, cwd)
        : null;
  return {
    breadcrumbPath,
    breadcrumbTrail,
    absolutePath,
    isHostFile,
    hostFolderPath: isFolder && isHostFile ? relativePath : null,
    previewPath: isFolder ? null : relativePath,
  };
}

export function useFilePreviewFile(
  {
    environmentId,
    cwd,
    relativePath: requestedPath,
    attachment,
    threadRef,
    folderTrail,
  }: Pick<
    FilePreviewPanelProps,
    "environmentId" | "cwd" | "relativePath" | "attachment" | "threadRef" | "folderTrail"
  >,
  messages: MessageResolver,
) {
  const attachmentOpen = attachment !== undefined;
  const queryPath = attachmentOpen ? requestedPath : resolveFilePreviewPath(requestedPath, cwd);
  const fileAccess = useFilesystemReadAccess(environmentId, messages);
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  // Even a media path needs a read to distinguish a file from a folder named assets.png.
  const file = useProjectFileQuery(
    environmentId,
    cwd,
    queryPath,
    !attachmentOpen && queryPath !== null,
    threadRef.threadId,
    messages,
  );
  // A bare name can resolve to a nested file. Read by the original path and render the resolved one.
  const relativePath = file.data?.relativePath ?? queryPath;
  const kind = classifyFile(relativePath);
  // A trail implies a folder before reads settle, preventing flashes while navigating up.
  const unsettledFolder = folderTrail !== undefined && file.data === null && file.error === null;
  const isFolder = !attachmentOpen && (file.isNotFile || unsettledFolder);

  return {
    file,
    fileAccess,
    canWriteFiles,
    queryPath,
    relativePath,
    isFolder,
    kind,
    refreshFileRead: !kind.isMedia && !kind.isPdf && !kind.isDocument,
    ...resolvePanelPaths(relativePath, cwd, folderTrail, attachmentOpen, isFolder),
  };
}

export type FilePreviewFile = ReturnType<typeof useFilePreviewFile>;

export function useFileQueryRevision(
  environmentId: EnvironmentId,
  cwd: string,
  threadId: ScopedThreadRef["threadId"],
  preview: FilePreviewFile,
  attachmentOpen: boolean,
  selectedFilePending: boolean,
  workspaceMutationId: string | null,
) {
  const { fileAccess, queryPath, isFolder, refreshFileRead } = preview;
  const { canReadFiles, canReadThreadFiles } = fileAccess;
  const canRead = canReadFiles || canReadThreadFiles;
  // Skip mutation reads for media and documents; folders still detect conversion to files.
  const needsMutationRead = isFolder || refreshFileRead;
  const canRefresh = canRead && !attachmentOpen && !selectedFilePending;
  useAtomMount(
    canRefresh && queryPath !== null && needsMutationRead
      ? revisionedQuery(
          getProjectFileQueryAtom(
            environmentId,
            cwd,
            queryPath,
            canReadFiles ? undefined : threadId,
          ),
          workspaceMutationId,
        )
      : NO_FILE_REVISION_ATOM,
  );
}
