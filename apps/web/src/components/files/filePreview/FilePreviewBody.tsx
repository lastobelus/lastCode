import { lazy, Suspense, type ComponentProps, type RefObject } from "react";
import { T, useMessages, Var } from "gt-react";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { Spinner } from "~/components/ui/spinner";
import { DiffWorkerPoolProvider } from "../../DiffWorkerPoolProvider";
import { AttachmentFilePreview } from "../AttachmentFilePreview";
import { DelimitedTablePreview } from "../DelimitedTablePreview";
import { WorkspaceBrowserPreview } from "../WorkspaceBrowserPreview";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "../ReadOnlySourcePreview";
import { useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { nextFileCommentId } from "../fileCommentAnnotations";
import { projectFileCacheKey } from "../fileContentRevision";
import { filePreviewReadErrorMessage } from "../filePreviewMode";
import { FileSurfaceLoading } from "../fileSurfaceChrome";
import { EditableFileSurface, type FileEditor } from "./EditableFileSurface";
import { RenderedMarkdownSurface } from "./RenderedMarkdownSurface";
import {
  WorkspaceAudioPreview,
  WorkspaceImagePreview,
  WorkspaceVideoPreview,
} from "./WorkspaceMediaPreview";
import { WorkspaceDocumentPreview } from "./WorkspaceDocumentPreview";
import { WorkspaceLargeTextPreview } from "./WorkspaceLargeTextPreview";
import { withRefreshRevision } from "./previewRevision";
import type { FilePreviewPanelProps } from "./types";
import type { useFileLineReveal } from "./useFileLineReveal";
import type { FilePreviewFile } from "./useFilePreviewFile";
import type { RenderedPreview } from "./useRenderedPreview";

const MermaidFilePreview = lazy(() =>
  import("../MermaidFilePreview").then((module) => ({ default: module.MermaidFilePreview })),
);

interface BodyProps {
  panel: FilePreviewPanelProps;
  preview: FilePreviewFile;
  rendered: RenderedPreview;
  showsLargeText: boolean;
  copyLargeText: RefObject<(() => Promise<string>) | null>;
  resolvedTheme: "light" | "dark";
  wordWrap: boolean;
  fileRefreshRevision: number;
  documentActionsTarget: HTMLElement | null | undefined;
  fileLineReveal: ReturnType<typeof useFileLineReveal>;
  onEditorChange: (editor: FileEditor | null) => void;
  onQuoteSelection: (filePath: string, selection: ReadOnlySourceQuoteSelection) => void;
}

function workspaceAssetKind({ preview, rendered, showsLargeText }: BodyProps) {
  if (preview.kind.isVideo) return "video";
  if (preview.kind.isAudio) return "audio";
  if (preview.kind.isImage) return "image";
  if (rendered.renderBrowserFile) return "browser";
  if (showsLargeText) return "large-text";
  const isBinary = preview.file.readError?.failure === "binary_file";
  return preview.kind.isDocument || isBinary ? "document" : null;
}

function WorkspaceAssetBody({
  body,
  kind,
  relativePath,
  absolutePath,
}: {
  body: BodyProps;
  kind: NonNullable<ReturnType<typeof workspaceAssetKind>>;
  relativePath: string;
  absolutePath: string;
}) {
  const { panel, preview, rendered, fileRefreshRevision } = body;
  const { environmentId, threadRef, cwd, workspaceMutationId } = panel;
  const draft = typeof panel.composerDraftTarget === "string";
  const assetProps = {
    environmentId,
    threadRef,
    draft,
    absolutePath,
    workspaceRoot: cwd,
    workspaceMutationId: withRefreshRevision(workspaceMutationId, fileRefreshRevision),
  };
  const assetKey = `${environmentId}:${threadRef.threadId}:${absolutePath}`;
  switch (kind) {
    case "video":
      return <WorkspaceVideoPreview key={assetKey} {...assetProps} name={relativePath} />;
    case "audio":
      return <WorkspaceAudioPreview key={assetKey} {...assetProps} name={relativePath} />;
    case "image":
      return (
        <WorkspaceImagePreview
          key={absolutePath}
          {...assetProps}
          name={relativePath}
          workspaceMutationId={workspaceMutationId}
          refreshRevision={fileRefreshRevision}
        />
      );
    case "browser":
      return (
        <WorkspaceBrowserPreview
          key={assetKey}
          {...assetProps}
          title={relativePath}
          revision={fileRefreshRevision}
        />
      );
    case "large-text":
      return (
        <WorkspaceLargeTextPreview
          key={`${threadRef.threadId}:${absolutePath}:${rendered.renderTable}:${rendered.renderMarkdown}:${fileRefreshRevision}`}
          environmentId={environmentId}
          threadRef={threadRef}
          absolutePath={absolutePath}
          draftCwd={draft ? cwd : null}
          name={relativePath}
          delimiter={rendered.renderTable ? rendered.tableDelimiter : null}
          markdownCwd={rendered.renderMarkdown ? cwd : null}
          copyContents={body.copyLargeText}
          preview={preview.file.data?.contents ?? ""}
          sizeBytes={preview.file.data?.byteLength ?? 0}
          onPostRender={(complete) => body.fileLineReveal("codeView", complete)}
          workspaceMutationId={workspaceMutationId}
          refreshRevision={fileRefreshRevision}
          revealLine={panel.revealLine}
          revealRequestId={panel.revealRequestId}
          wordWrap={body.wordWrap}
          onQuoteSelection={(selection) => body.onQuoteSelection(relativePath, selection)}
        />
      );
    case "document":
      return (
        <WorkspaceDocumentPreview
          key={assetKey}
          {...assetProps}
          document={preview.kind.isDocument}
          sourceOnly={preview.kind.isHtml}
          name={relativePath.split(/[\\/]/).at(-1) || relativePath}
          workspaceMutationId={workspaceMutationId}
          refreshRevision={fileRefreshRevision}
          actionsTarget={body.documentActionsTarget}
        />
      );
  }
}

function WorkspaceSourcePreview({
  cwd,
  name,
  text,
  ...props
}: Omit<ComponentProps<typeof SourceFilePreview>, "cacheKey"> & { cwd: string }) {
  const cacheKey = projectFileCacheKey(cwd, name, text);
  return <SourceFilePreview {...props} name={name} text={text} cacheKey={cacheKey} />;
}

function renderTextFile(body: BodyProps, relativePath: string, data: ProjectReadFileResult) {
  const { panel, preview, rendered, fileRefreshRevision, fileLineReveal, wordWrap } = body;
  const { environmentId, threadRef, cwd, workspaceMutationId, onPendingChange } = panel;
  if (rendered.renderMermaid) {
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <MermaidFilePreview text={data.contents} />
      </Suspense>
    );
  }

  const readOnlyPath = preview.isHostFile || !preview.canWriteFiles;
  const readOnly = data.truncated || data.readOnly === true || readOnlyPath;
  if (rendered.renderMarkdown) {
    return (
      <RenderedMarkdownSurface
        key={relativePath}
        environmentId={environmentId}
        cwd={cwd}
        relativePath={relativePath}
        threadRef={threadRef}
        contents={data.contents}
        // Refresh embedded images along with the file.
        workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
        readOnly={readOnly}
        onPendingChange={onPendingChange}
      />
    );
  }

  const fileKey = `${threadRef.threadId}:${relativePath}`;
  const delimiter = rendered.renderTable ? rendered.tableDelimiter : null;
  if (delimiter) {
    return (
      <DelimitedTablePreview
        key={fileKey}
        name={relativePath}
        text={data.contents}
        truncated={data.truncated}
        delimiter={delimiter}
      />
    );
  }
  if (readOnly) {
    return (
      <WorkspaceSourcePreview
        key={fileKey}
        cwd={cwd}
        name={relativePath}
        text={data.contents}
        onPostRender={fileLineReveal("codeView")}
        wordWrap={wordWrap}
        onQuoteSelection={(selection) => body.onQuoteSelection(relativePath, selection)}
      />
    );
  }

  return (
    <DiffWorkerPoolProvider>
      <EditableFileSurface
        key={`${fileKey}:${body.resolvedTheme}`}
        environmentId={environmentId}
        projectId={panel.projectId}
        cwd={cwd}
        relativePath={relativePath}
        composerDraftTarget={panel.composerDraftTarget}
        contents={data.contents}
        resolvedTheme={body.resolvedTheme}
        revealRequestId={panel.revealRequestId}
        wordWrap={wordWrap}
        onPostRender={fileLineReveal("virtualizer")}
        onPendingChange={onPendingChange}
        onEditorChange={body.onEditorChange}
      />
    </DiffWorkerPoolProvider>
  );
}

function FileReadFailure({
  cwd,
  error,
  readError,
  isHostFile,
}: Pick<FilePreviewFile["file"], "readError"> & {
  cwd: string;
  error: string;
  isHostFile: boolean;
}) {
  const messages = useMessages();
  const attemptedPath = readError?.resolvedPath ?? readError?.operationPath;
  return (
    <div role="alert" className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto">
      <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
        <p className="text-destructive">
          {readError ? filePreviewReadErrorMessage(readError, messages) : error}
        </p>
        {attemptedPath ? (
          <p className="text-muted-foreground">
            <T>
              Attempted path
              <code className="block break-all font-mono text-foreground select-all">
                <Var>{attemptedPath}</Var>
              </code>
            </T>
          </p>
        ) : null}
        {!isHostFile ? (
          <p className="text-muted-foreground">
            <T>
              Workspace folder:{" "}
              <code className="break-all font-mono select-all">
                <Var>{readError?.cwd ?? cwd}</Var>
              </code>
              . Check the link's path or locate the file in Files.
            </T>
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function FilePreviewBody(input: Omit<BodyProps, "onQuoteSelection">) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const body: BodyProps = {
    ...input,
    onQuoteSelection: (filePath, selection) =>
      addReviewComment(
        input.panel.composerDraftTarget,
        buildFileReviewComment({
          id: nextFileCommentId(),
          filePath,
          startLine: selection.startLine,
          endLine: selection.endLine,
          text: "",
          contents: selection.contents,
        }),
      ),
  };
  const { panel, preview } = body;
  const { relativePath, absolutePath, isFolder, isHostFile, file } = preview;
  if (isFolder || !relativePath) return null;

  const { attachment, environmentId, threadRef, cwd } = panel;
  if (attachment) {
    return (
      <AttachmentFilePreview
        key={`${environmentId}:${attachment.id}`}
        name={attachment.name}
        mimeType={attachment.mimeType}
        sizeBytes={attachment.sizeBytes}
        asset={{ environmentId, attachmentId: attachment.id }}
        htmlRender={attachment.htmlRender === true}
        onAttachFile={panel.onAttachFile}
        threadRef={threadRef}
      />
    );
  }
  const assetKind = absolutePath ? workspaceAssetKind(body) : null;
  if (assetKind && absolutePath) {
    return (
      <WorkspaceAssetBody
        body={body}
        kind={assetKind}
        relativePath={relativePath}
        absolutePath={absolutePath}
      />
    );
  }
  if (file.data) return renderTextFile(body, relativePath, file.data);
  if (file.error)
    return (
      <FileReadFailure
        cwd={cwd}
        error={file.error}
        readError={file.readError}
        isHostFile={isHostFile}
      />
    );
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <Spinner size="lg" />
    </div>
  );
}
