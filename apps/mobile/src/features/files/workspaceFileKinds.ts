import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import {
  filePreviewKind,
  isWorkspaceBrowserPreviewPath,
  isWorkspaceImagePreviewPath,
} from "@t3tools/shared/filePreview";

import { isAudioPreviewFile, isMarkdownPreviewFile, isVideoPreviewFile } from "./filePath";

export interface WorkspaceFileKinds {
  readonly isVideo: boolean;
  readonly isAudio: boolean;
  readonly isEpub: boolean;
  readonly isBrowser: boolean;
  readonly isImage: boolean;
  readonly isMarkdown: boolean;
  readonly delimiter: "," | "\t" | null;
  /** Played or rendered from an asset URL rather than from the file's text. */
  readonly isAssetPreview: boolean;
  /** Always shown as a preview; there is no source view to switch to. */
  readonly isPreviewOnly: boolean;
  readonly canPreview: boolean;
}

const NO_FILE_KINDS: WorkspaceFileKinds = {
  isVideo: false,
  isAudio: false,
  isEpub: false,
  isBrowser: false,
  isImage: false,
  isMarkdown: false,
  delimiter: null,
  isAssetPreview: false,
  isPreviewOnly: false,
  canPreview: false,
};

export function workspaceFileKinds(path: string | null): WorkspaceFileKinds {
  if (path === null) return NO_FILE_KINDS;
  const isVideo = isVideoPreviewFile(path);
  const isAudio = !isVideo && isAudioPreviewFile(path);
  const isEpub = filePreviewKind({ name: path }) === "epub";
  const isBrowser = !isVideo && isWorkspaceBrowserPreviewPath(path);
  const isImage = !isVideo && isWorkspaceImagePreviewPath(path);
  const isMarkdown = isMarkdownPreviewFile(path);
  const delimiter = filePreviewDelimiter({ name: path });
  const isPreviewOnly = isVideo || isAudio || isEpub;
  const isAssetPreview = isPreviewOnly || isBrowser || isImage;
  return {
    isVideo,
    isAudio,
    isEpub,
    isBrowser,
    isImage,
    isMarkdown,
    delimiter,
    isAssetPreview,
    isPreviewOnly,
    canPreview: isAssetPreview || isMarkdown || delimiter !== null,
  };
}
