import { shortcutLabelForCommand } from "~/keybindings";
import {
  CheckIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  FolderTree,
  Globe2,
  RotateCw,
  Table2Icon,
  WrapTextIcon,
} from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import type { RefCallback, RefObject } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { fileManagerActionForPath } from "~/components/chat/OpenInPicker.logic";
import { ScrollArea } from "~/components/ui/scroll-area";
import { FileBreadcrumbs } from "../FileBreadcrumbs";
import { FILE_SURFACE_SUBHEADER_CLASS, FileSurfaceAction } from "../fileSurfaceChrome";
import { LargeFileActions } from "./WorkspaceLargeTextPreview";
import type { useFileDownload } from "../useFileDownload";
import type { FilePreviewPanelProps } from "./types";
import type { FilePreviewFile } from "./useFilePreviewFile";
import type { RenderedPreview, RenderedPreviewMode } from "./useRenderedPreview";

function renderedToggleLabel(
  mode: RenderedPreviewMode,
  rendered: boolean,
  resolve: MessageResolver,
): string {
  if (mode === "mermaid")
    return rendered ? resolve(msg("Show Mermaid source")) : resolve(msg("Show rendered diagram"));
  if (mode === "markdown")
    return rendered ? resolve(msg("Show markdown source")) : resolve(msg("Show rendered markdown"));
  if (mode === "table") return rendered ? resolve(msg("Show source")) : resolve(msg("Show table"));
  return rendered ? resolve(msg("Show HTML source")) : resolve(msg("Show rendered page"));
}

function RenderedPreviewAction({ mode, pressed, onPress }: NonNullable<RenderedPreview["toggle"]>) {
  const messages = useMessages();
  const Icon = pressed ? Code2Icon : mode === "table" ? Table2Icon : EyeIcon;
  return (
    <FileSurfaceAction
      label={renderedToggleLabel(mode, pressed, messages)}
      pressed={pressed}
      onPress={onPress}
    >
      <Icon className="size-3.5" />
    </FileSurfaceAction>
  );
}

interface TextActionsProps {
  renderedToggle: RenderedPreview["toggle"];
  showWrapToggle: boolean;
  wordWrap: boolean;
  onToggleWrap: () => void;
  onCopy: (() => void) | null;
  isCopied: boolean;
}

function TextActions({
  renderedToggle,
  showWrapToggle,
  wordWrap,
  onToggleWrap,
  onCopy,
  isCopied,
}: TextActionsProps) {
  const gt = useGT();
  const CopyStateIcon = isCopied ? CheckIcon : CopyIcon;
  return (
    <>
      {showWrapToggle ? (
        <FileSurfaceAction
          label={wordWrap ? gt`Disable word wrap` : gt`Enable word wrap`}
          pressed={wordWrap}
          onPress={onToggleWrap}
        >
          <WrapTextIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {renderedToggle ? <RenderedPreviewAction {...renderedToggle} /> : null}
      {onCopy ? (
        <FileSurfaceAction label={isCopied ? gt`Copied` : gt`Copy contents`} onPress={onCopy}>
          <CopyStateIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
    </>
  );
}

interface FileActionsProps {
  onReload: (() => void) | null;
  onOpenInBrowser: (() => void) | null;
  onSave: (() => void) | null;
  documentActionsRef: RefCallback<HTMLDivElement>;
  onToggleExplorer: (() => void) | null;
  explorerOpen: boolean;
}

function FileActions({
  onReload,
  onOpenInBrowser,
  onSave,
  documentActionsRef,
  onToggleExplorer,
  explorerOpen,
}: FileActionsProps) {
  const gt = useGT();
  return (
    <>
      {onReload ? (
        <FileSurfaceAction label={gt`Reload preview`} onPress={onReload}>
          <RotateCw className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {onOpenInBrowser ? (
        <FileSurfaceAction label={gt`Open file in preview browser`} onPress={onOpenInBrowser}>
          <Globe2 className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {onSave ? (
        <FileSurfaceAction label={gt`Save file`} onPress={onSave}>
          <DownloadIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {/* Document previews render their actions here instead of a second header row. */}
      <div ref={documentActionsRef} className="contents" />
      {onToggleExplorer ? (
        <FileSurfaceAction
          label={explorerOpen ? gt`Hide file explorer` : gt`Show file explorer`}
          pressed={explorerOpen}
          onPress={onToggleExplorer}
        >
          <FolderTree className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
    </>
  );
}

export function fileToolbarPaths(
  preview: FilePreviewFile,
  renderBrowserFile: boolean,
  showsLargeText: boolean,
) {
  const { kind, absolutePath, relativePath, previewPath, file } = preview;
  const hasPreview = previewPath !== null;
  const isBinary = file.readError?.failure === "binary_file";
  const documentOwnsSave = !kind.isMedia && !renderBrowserFile && (kind.isDocument || isBinary);
  const previewOwnsSave = kind.isPdf || showsLargeText || documentOwnsSave;
  return {
    savePath: hasPreview && !previewOwnsSave ? absolutePath : null,
    largeTextPath:
      showsLargeText && absolutePath && relativePath ? { absolutePath, relativePath } : null,
  };
}

interface HeaderProps {
  panel: FilePreviewPanelProps;
  preview: FilePreviewFile;
  breadcrumbRef: RefObject<HTMLDivElement | null>;
  documentActionsRef: RefCallback<HTMLDivElement>;
  onNavigateFolder: (crumbPath: string) => void;
  openInPath: string | null;
  fileManagerAction: ReturnType<typeof fileManagerActionForPath>;
  toolbarPaths: ReturnType<typeof fileToolbarPaths>;
  downloadFile: ReturnType<typeof useFileDownload>;
  copyLargeText: RefObject<(() => Promise<string>) | null>;
  textActions: TextActionsProps;
  fileActions: Omit<FileActionsProps, "onSave" | "documentActionsRef" | "onToggleExplorer"> & {
    onToggleExplorer: () => void;
  };
}

export function FilePreviewHeader({
  panel,
  preview,
  breadcrumbRef,
  documentActionsRef,
  onNavigateFolder,
  openInPath,
  fileManagerAction,
  toolbarPaths: { savePath, largeTextPath },
  downloadFile,
  copyLargeText,
  textActions,
  fileActions,
}: HeaderProps) {
  const { breadcrumbPath, breadcrumbTrail, relativePath, file, fileAccess } = preview;
  if (breadcrumbPath === null || breadcrumbTrail === null) return null;

  const canToggleExplorer =
    fileAccess.canReadFiles && !preview.isHostFile && preview.previewPath !== null;

  return (
    <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
      <ScrollArea
        radius="none"
        ref={breadcrumbRef}
        hideScrollbars
        scrollFade
        className="min-w-0 flex-1"
        data-file-breadcrumbs
      >
        <div className="flex h-full w-max min-w-full items-center text-xs">
          {fileAccess.canReadFiles ? (
            <FileBreadcrumbs
              cwd={panel.cwd}
              environmentId={panel.environmentId}
              onNavigateFolder={onNavigateFolder}
              onOpenFile={panel.onOpenFile}
              projectName={panel.projectName}
              relativePath={breadcrumbPath}
              trail={breadcrumbTrail}
              workspaceMutationId={panel.workspaceMutationId}
            />
          ) : (
            <span className="px-3">{relativePath}</span>
          )}
        </div>
      </ScrollArea>
      {openInPath ? (
        <OpenInPicker
          environmentId={panel.environmentId}
          openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
            panel.keybindings,
            "editor.openFavorite",
          )}
          availableEditors={panel.availableEditors}
          enableShortcut={panel.openInShortcutEnabled}
          openInCwd={openInPath}
          openInCwdIsFile={file.isFile}
          compact
          fileManagerAction={fileManagerAction}
        />
      ) : null}
      <TextActions {...textActions} />
      {largeTextPath ? (
        <LargeFileActions
          environmentId={panel.environmentId}
          threadRef={panel.threadRef}
          absolutePath={largeTextPath.absolutePath}
          draftCwd={typeof panel.composerDraftTarget === "string" ? panel.cwd : null}
          name={largeTextPath.relativePath}
          copyContents={copyLargeText}
        />
      ) : null}
      <FileActions
        {...fileActions}
        documentActionsRef={documentActionsRef}
        onSave={downloadFile && savePath !== null ? () => downloadFile(panel.cwd, savePath) : null}
        onToggleExplorer={canToggleExplorer ? fileActions.onToggleExplorer : null}
      />
    </div>
  );
}
