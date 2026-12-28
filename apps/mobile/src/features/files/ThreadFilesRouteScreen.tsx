import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { environmentSession } from "../../state/session";
import {
  StackActions,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useId, useMemo, useState, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg from "react-native-svg";
import { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FILE_COMMENT_SECTION_TITLE } from "@t3tools/shared/reviewCommentFormat";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { DelimitedFilePreview } from "./DelimitedFilePreview";
import { AudioFilePreview } from "./AudioFilePreview";
import { EpubFilePreview } from "./EpubFilePreview";
import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { LoadingScreen } from "../../components/LoadingScreen";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useHostFileAccess } from "../../state/lastcodeHostFileAccess";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useUnloadedAssetUrl } from "../../state/assets";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentConnection } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { fileReturnToThread } from "../threads/thread-inspector-navigation";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { FileTreeBrowser } from "./FileTreeBrowser";
import { useFileTreeEntries } from "./useFileTreeEntries";
import { preloadWorkspaceFileContents } from "./preload-workspace-file";
import { buildNativeSourceCommentData } from "./nativeSourceFileAdapter";
import { prepareSourceFileDocument } from "./source-file-document";
import { SourceFileSurface } from "./SourceFileSurface";
import { ReviewSelectionActionBar } from "../review/ReviewSheet";
import { useReviewCommentSelectionController } from "../review/useReviewCommentSelectionController";
import { ThreadFileNavigatorPane } from "./thread-file-navigator-pane";
import { AppBar } from "../../components/ui/AppBar";
import { Toast } from "../../components/ui/Toast";
import { useContentTopInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { WorkspaceFileImagePreview } from "./WorkspaceFileImagePreview";
import { WorkspaceFilePreviewError } from "./WorkspaceFilePreviewError";
import { WorkspaceFileVideoPreview } from "./WorkspaceFileVideoPreview";
import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";
import {
  basename,
  fileHeaderSubtitle,
  fileRoutePathSegments,
  resolveWorkspaceFilePath,
  resolveWorkspaceRelativeFilePath,
  isSvgImagePreviewFile,
  needsWorkspaceFileContents,
} from "./filePath";
import { type WorkspaceFileKinds, workspaceFileKinds } from "./workspaceFileKinds";
import { type WorkspaceFilePreview, useWorkspaceFilePreview } from "./useWorkspaceFilePreview";
import { type FileMenuAction, useFileMenuActions } from "./useFileMenuActions";
import { useWorkspaceFileText } from "./useWorkspaceFileText";

function FilesBrowserHeader(props: {
  readonly projectName: string;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onRefresh: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  return (
    <AppBar
      title={gt({ context: "screen title, workspace files" })`Files`}
      subtitle={props.projectName}
      onBack={props.onBack}
      hideBottomBorder
      matchSearchSurface
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt`Search files`,
        closeAccessibilityLabel: gt`Close file search`,
        clearAccessibilityLabel: gt`Clear file search`,
      }}
      refresh={{ accessibilityLabel: gt`Refresh files`, onPress: props.onRefresh }}
    />
  );
}

function FileHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly activeMode: string;
  readonly fileInspectorSupported: boolean;
  readonly onBack: () => void;
  readonly onReturnToThread: () => void;
  readonly actions: ReadonlyArray<FileMenuAction>;
}) {
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const gt = useGT();
  const { panes } = useWorkspacePaneState();
  const modes = props.actions.filter(({ inline }) => inline);
  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      onBack={props.onBack}
      hideBottomBorder
      backInSplitView={
        props.fileInspectorSupported
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={
        props.fileInspectorSupported
          ? [
              {
                accessibilityLabel: panes.auxiliaryPaneVisible
                  ? gt`Hide file navigator`
                  : gt`Show file navigator`,
                icon: "sidebar.right",
                selected: panes.auxiliaryPaneVisible,
                onPress: toggleAuxiliaryPane,
              },
            ]
          : undefined
      }
      menus={[
        {
          title: gt`File actions`,
          icon: "ellipsis",
          separateBackground: false,
          items: [
            ...(modes.length > 0
              ? [
                  {
                    id: "modes",
                    inline: true,
                    items: modes.map((action) => ({
                      ...action,
                      selected: action.id === props.activeMode,
                    })),
                  },
                ]
              : []),
            ...props.actions.filter(({ inline }) => !inline),
          ],
        },
      ]}
    />
  );
}

type FileViewMode = "preview" | "source";

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

function normalizeRoutePath(value: string | string[] | undefined): string | null {
  const path = Array.isArray(value) ? value.join("/") : value;
  if (path === undefined || path.trim().length === 0) {
    return null;
  }
  return path;
}

function normalizeRouteLine(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function resolveFileViewMode(input: {
  readonly kinds: WorkspaceFileKinds;
  readonly relativePath: string | null;
  readonly override: { readonly path: string; readonly mode: FileViewMode } | null;
  readonly targetLine: number | null;
}): FileViewMode {
  const { kinds } = input;
  if (kinds.isPreviewOnly) return "preview";
  if (!kinds.canPreview) return "source";
  if (input.relativePath !== null && input.override?.path === input.relativePath) {
    return input.override.mode;
  }
  // A link to a line of a table opens its source so the line is visible.
  if (input.targetLine !== null && kinds.delimiter !== null) return "source";
  return kinds.isAssetPreview || kinds.delimiter !== null ? "preview" : "source";
}

function selectedFileSegments(cwd: string | null, directoryPath: string | null, path: string) {
  const hostPath = directoryPath === null ? null : resolveWorkspaceFilePath(directoryPath, path);
  // A tree entry is already workspace-relative; resolving `~/` here would read it as home.
  return fileRoutePathSegments(
    projectPanelPath(
      hostPath === null ? path : (resolveWorkspaceRelativeFilePath(cwd, hostPath) ?? hostPath),
    ),
  );
}

interface FileContentProps {
  readonly activeMode: FileViewMode;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly preview: WorkspaceFilePreview;
  readonly fileContents: string | null;
  readonly fileError: string | null;
  readonly relativePath: string;
  readonly threadId: ThreadId | null;
  readonly initialLine: number | null;
  readonly truncated: boolean;
  /** Renders Markdown in lazily parsed chunks; set for files past the 1 MB preview. */
  readonly selectable: boolean;
  readonly selectedRowIds?: ReadonlyArray<string> | undefined;
  readonly onPressLine?: ComponentProps<typeof SourceFileSurface>["onPressLine"];
  readonly onRefresh?: () => Promise<void> | void;
}

function FileContent(props: FileContentProps) {
  const kinds = workspaceFileKinds(props.relativePath);
  const showsAsset =
    kinds.isPreviewOnly || (props.activeMode === "preview" && (kinds.isImage || kinds.isBrowser));
  if (!showsAsset) return <FileTextContent {...props} kinds={kinds} />;
  if (props.preview.failure !== null) {
    return (
      <WorkspaceFilePreviewError
        environmentId={props.environmentId}
        reason={props.preview.failure}
        onRetry={props.preview.retry}
      />
    );
  }
  return (
    <FileAssetPreview
      environmentId={props.environmentId}
      kinds={kinds}
      relativePath={props.relativePath}
      preview={props.preview}
    />
  );
}

function FileAssetPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly kinds: WorkspaceFileKinds;
  readonly relativePath: string;
  readonly preview: WorkspaceFilePreview;
}) {
  const gt = useGT();
  // The parent remounts this for another file, Refresh and Retry.
  const file = useUnloadedAssetUrl(props.preview.uri);
  const loadEvents = {
    onLoad: () => file.setLoaded(true),
    onLoadError: () => file.setLoaded(false),
  };
  // Reopening a mutable host file must not reuse a poster from an earlier visit.
  const thumbnailInstanceId = useId();
  const { kinds, preview } = props;
  const name = basename(props.relativePath);
  if (kinds.isVideo) {
    return (
      <WorkspaceFileVideoPreview
        name={name}
        thumbnailKey={`workspace-video:${thumbnailInstanceId}`}
        uri={preview.uri}
        source={preview.videoSource}
        resolvePlaybackUri={preview.asset.refresh}
      />
    );
  }
  if (kinds.isAudio) {
    return file.url === null ? (
      <FilePreviewLoading message={gt`Loading file...`} />
    ) : (
      <AudioFilePreview
        uri={file.url}
        environmentId={props.environmentId}
        onRetry={preview.retry}
        onLoaded={file.setLoaded}
      />
    );
  }
  if (kinds.isEpub) {
    return <EpubFilePreview key={file.url} uri={file.url} name={name} {...loadEvents} />;
  }
  if (kinds.isImage && !isSvgImagePreviewFile(props.relativePath)) {
    return (
      <WorkspaceFileImagePreview
        accessibilityLabel={name}
        uri={preview.uri}
        actionsSource={preview.mediaSource}
      />
    );
  }
  return <WorkspaceFileWebPreview uri={file.url} {...loadEvents} />;
}

function FileTextContent(props: FileContentProps & { readonly kinds: WorkspaceFileKinds }) {
  const gt = useGT();
  const barOverlap = useContentTopInset();
  if (props.fileError && props.fileContents === null) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState title={gt`File unavailable`} detail={props.fileError} />
      </View>
    );
  }
  if (props.fileContents === null) {
    return <FilePreviewLoading message={gt`Loading file...`} />;
  }
  return (
    <View className="flex-1 bg-sheet" style={{ paddingTop: props.truncated ? barOverlap : 0 }}>
      {props.truncated ? (
        <FilePreviewNotice title={gt`Partial file`}>
          {gt`Preview limited to the first 1 MB of a truncated file.`}
        </FilePreviewNotice>
      ) : null}
      <FileTextBody {...props} contents={props.fileContents} />
    </View>
  );
}

function FileTextBody(
  props: FileContentProps & { readonly kinds: WorkspaceFileKinds; readonly contents: string },
) {
  const { kinds } = props;
  const showsPreview = props.activeMode === "preview";
  if (showsPreview && kinds.delimiter) {
    return (
      <DelimitedFilePreview
        table={parseDelimitedPreview(props.contents, kinds.delimiter, {
          inputComplete: !props.truncated,
        })}
      />
    );
  }
  if (showsPreview && kinds.isMarkdown) {
    return (
      <FileMarkdownPreview
        cwd={props.cwd}
        environmentId={props.environmentId}
        markdown={props.contents}
        relativePath={props.relativePath}
        threadId={props.threadId}
        onRefresh={props.onRefresh}
      />
    );
  }
  return (
    <SourceFileSurface
      key={props.initialLine}
      contents={props.contents}
      path={props.relativePath}
      initialLine={props.initialLine}
      headerInsetTop={props.truncated ? 0 : undefined}
      selectable={props.selectable}
      {...(props.selectedRowIds === undefined ? {} : { selectedRowIds: props.selectedRowIds })}
      {...(props.onPressLine === undefined ? {} : { onPressLine: props.onPressLine })}
      onRefresh={props.onRefresh}
    />
  );
}

type ThreadFilesRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId?: string;
  readonly cwd?: string;
  readonly projectName?: string;
}>;

type ThreadFileRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId?: string;
  readonly path: string[];
  readonly line?: string;
  readonly cwd?: string;
  readonly projectName?: string;
}>;

function useThreadFilesWorkspace(params: {
  readonly environmentId?: string | string[];
  readonly threadId?: string | string[];
  readonly cwd?: string | string[];
  readonly projectName?: string | string[];
  readonly path?: string | string[];
}) {
  const routeEnvironmentId = firstRouteParam(params.environmentId);
  const routeThreadId = firstRouteParam(params.threadId);
  const routeCwd = firstRouteParam(params.cwd);
  const routeProjectName = firstRouteParam(params.projectName);
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const environmentId =
    routeEnvironmentId !== null
      ? EnvironmentId.make(routeEnvironmentId)
      : (selectedThread?.environmentId ?? null);
  const threadId = routeThreadId !== null ? ThreadId.make(routeThreadId) : null;
  const project = selectedThreadProject as {
    readonly title?: string;
    readonly workspaceRoot?: string;
  } | null;

  return {
    cwd: routeCwd ?? selectedThreadCwd ?? project?.workspaceRoot ?? null,
    environmentId,
    projectName: routeProjectName ?? project?.title ?? "Files",
    relativePath: normalizeRoutePath(params.path),
    selectedThread,
    threadId,
  };
}

function FilesUnavailable({
  title,
  detail,
  onBack,
}: {
  title?: string;
  detail?: string;
  onBack: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-1 bg-sheet">
      <AppBar
        title={gt({ context: "screen title, workspace files" })`Files`}
        onBack={onBack}
        onBackToList={onBack}
        hideBottomBorder
      />
      <ScreenContent>
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={title ?? gt`Files unavailable`}
            detail={detail ?? gt`This thread does not have an active workspace path.`}
          />
        </View>
      </ScreenContent>
    </View>
  );
}

function FilesToolbarBottomFade() {
  const sheetColor = String(useUniwindTheme()["--color-sheet"]);

  if (process.env.EXPO_OS !== "ios") {
    return null;
  }

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-x-0 bottom-0 z-[1] h-28"
    >
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="files-toolbar-bottom-fade" x1="0%" x2="0%" y1="0%" y2="100%">
            <Stop offset="0%" stopColor={sheetColor} stopOpacity={0} />
            <Stop offset="58%" stopColor={sheetColor} stopOpacity={0.72} />
            <Stop offset="100%" stopColor={sheetColor} stopOpacity={0.96} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#files-toolbar-bottom-fade)" />
      </Svg>
    </View>
  );
}

type GT = ReturnType<typeof useGT>;

/** The loading or unavailable screen shown until files can be read from a workspace. */
function fileAccessBlocker(
  gt: GT,
  input: {
    readonly canRead: boolean;
    readonly isPending: boolean;
    readonly error: string | null;
    readonly cwd: string | null;
    readonly onBack: () => void;
  },
): ReactNode | null {
  if (!input.canRead) {
    if (input.isPending) {
      return (
        <LoadingScreen message={gt`Checking file access...`} messagePlacement="above-spinner" />
      );
    }
    return (
      <FilesUnavailable
        detail={input.error ?? gt`This connection cannot read host files.`}
        onBack={input.onBack}
      />
    );
  }
  return input.cwd === null ? <FilesUnavailable onBack={input.onBack} /> : null;
}

type FileScreenGate =
  | { readonly ready: false; readonly screen: ReactNode }
  | {
      readonly ready: true;
      readonly environmentId: EnvironmentId;
      readonly cwd: string;
      readonly relativePath: string;
    };

function fileScreenGate(
  gt: GT,
  input: {
    readonly environmentId: EnvironmentId | null;
    readonly threadPending: boolean;
    readonly canRead: boolean;
    readonly isPending: boolean;
    readonly error: string | null;
    readonly cwd: string | null;
    readonly relativePath: string | null;
    readonly metadataPending: boolean;
    readonly onBack: () => void;
  },
): FileScreenGate {
  const opening = () => (
    <LoadingScreen message={gt`Opening file...`} messagePlacement="above-spinner" />
  );
  const { environmentId, cwd, relativePath } = input;
  if (environmentId === null || input.threadPending) return { ready: false, screen: opening() };
  const blocker = fileAccessBlocker(gt, input);
  if (blocker !== null || cwd === null) return { ready: false, screen: blocker };
  if (relativePath === null) {
    return {
      ready: false,
      screen: (
        <FilesUnavailable
          title={gt`File unavailable`}
          detail={gt`This file path is invalid.`}
          onBack={input.onBack}
        />
      ),
    };
  }
  if (input.metadataPending) return { ready: false, screen: opening() };
  return { ready: true, environmentId, cwd, relativePath };
}

function WorkspaceTreeView(props: {
  readonly className: string;
  readonly title: string;
  readonly treeKey: string;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly entriesQuery: ReturnType<typeof useFileTreeEntries>;
  readonly onBack: () => void;
  readonly onSelectFile: (path: string) => void;
  readonly onPreviewFile?: (path: string) => void;
}) {
  const { entriesQuery } = props;
  const bottomInset = useUnadjustedBottomInset();
  return (
    <View className={props.className}>
      <FilesBrowserHeader
        projectName={props.title}
        searchQuery={props.searchQuery}
        onSearchQueryChange={props.onSearchQueryChange}
        onRefresh={entriesQuery.refresh}
        onBack={props.onBack}
      />
      <ScreenContent avoidsKeyboard>
        <FileTreeBrowser
          key={props.treeKey}
          revealSelection={entriesQuery.revealSelection}
          expandedPaths={entriesQuery.expandedPaths}
          setExpandedPaths={entriesQuery.setExpandedPaths}
          entries={entriesQuery.entries}
          loadingDirectories={entriesQuery.loadingDirectories}
          onLoadDirectory={entriesQuery.loadDirectory}
          error={entriesQuery.error}
          isPending={entriesQuery.isPending}
          isRefreshing={entriesQuery.isRefreshing}
          searchQuery={props.searchQuery}
          searchResultPaths={entriesQuery.searchResultPaths}
          searchTruncated={entriesQuery.searchTruncated}
          selectedPath={entriesQuery.selectedPath}
          bottomPadding={bottomInset}
          {...(props.onPreviewFile === undefined ? {} : { onPreviewFile: props.onPreviewFile })}
          onRefresh={entriesQuery.refresh}
          onSelectFile={(path) => {
            entriesQuery.selectPath(path);
            props.onSelectFile(path);
          }}
        />
        <FilesToolbarBottomFade />
      </ScreenContent>
    </View>
  );
}

export function ThreadFilesTreeScreen(props: ThreadFilesRouteScreenProps) {
  const navigation = useNavigation();
  const gt = useGT();
  const { fileInspector } = useWorkspacePaneState();
  const [searchQuery, setSearchQuery] = useState("");
  const { themeAppearance: highlightTheme } = useAppearancePreferences();
  const { cwd, environmentId, projectName, selectedThread, threadId } = useThreadFilesWorkspace(
    props.route.params,
  );
  const hasFileInspector = fileInspector.supported && threadId !== null;
  const messages = useMessages();
  const fileAccessSession = useEnvironmentQuery(
    environmentId !== null ? environmentSession.sessionStateAtom(environmentId) : null,
  );
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const entriesQuery = useFileTreeEntries({
    environmentId,
    cwd: canReadFiles && !hasFileInspector ? cwd : null,
    searchQuery,
  });
  const handleReturnToThread = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    if (environmentId !== null && threadId !== null) {
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: String(environmentId),
          threadId: String(threadId),
        }),
      );
    }
  };

  const handleSelectFile = (path: string) => {
    if (environmentId === null || cwd === null) {
      return;
    }
    const params = {
      environmentId: String(environmentId),
      ...(threadId === null ? { cwd, projectName } : { threadId: String(threadId) }),
      path: fileRoutePathSegments(projectPanelPath(path)),
    };
    if (threadId === null) {
      navigation.navigate("NewTaskFile", params);
      return;
    }
    if (hasFileInspector) {
      navigation.dispatch(StackActions.replace("ThreadFile", params));
      return;
    }
    navigation.navigate("ThreadFile", params);
  };
  const renderInspector = () =>
    environmentId !== null && cwd !== null ? (
      <ThreadFileNavigatorPane
        cwd={cwd}
        environmentId={environmentId}
        projectName={projectName}
        selectedPath={null}
        onSelectFile={handleSelectFile}
      />
    ) : null;
  const handlePreviewFile = (relativePath: string) => {
    if (environmentId === null || cwd === null) {
      return;
    }
    preloadWorkspaceFileContents({
      cwd,
      environmentId,
      relativePath: projectPanelPath(relativePath),
      theme: highlightTheme,
    });
  };
  const opening = environmentId === null || (threadId !== null && selectedThread === null);
  const blocker = opening
    ? null
    : fileAccessBlocker(gt, {
        canRead: canReadFiles,
        isPending: fileAccess.isPending,
        error: fileAccess.error,
        cwd,
        onBack: handleReturnToThread,
      });
  if (hasFileInspector && blocker === null) {
    return (
      <ThreadRouteScreen
        onReturnToThread={handleReturnToThread}
        renderInspector={renderInspector}
        route={props.route}
      />
    );
  }
  if (opening) {
    return <LoadingScreen message={gt`Opening files...`} messagePlacement="above-spinner" />;
  }
  if (blocker !== null) return blocker;

  return (
    <WorkspaceTreeView
      className="flex-1"
      title={projectName}
      treeKey={JSON.stringify([environmentId, cwd])}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      entriesQuery={entriesQuery}
      onBack={handleReturnToThread}
      onSelectFile={handleSelectFile}
      onPreviewFile={handlePreviewFile}
    />
  );
}

export function ThreadFileScreen(props: ThreadFileRouteScreenProps) {
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { fileInspector } = useWorkspacePaneState();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const params = props.route.params;
  const targetLine = normalizeRouteLine(firstRouteParam(params.line));
  const { cwd, environmentId, projectName, relativePath, selectedThread, threadId } =
    useThreadFilesWorkspace(props.route.params);
  const fileAccess = useHostFileAccess(environmentId);
  const { canReadFiles } = fileAccess;
  const canReadLinkedFile = threadId !== null && fileAccess.canReadLinkedFiles;
  const targetPath =
    cwd !== null && relativePath !== null ? resolveWorkspaceFilePath(cwd, relativePath) : null;
  const metadata = useEnvironmentQuery(
    canReadFiles && environmentId !== null && targetPath !== null
      ? projectEnvironment.fileMetadata({ environmentId, input: { path: targetPath } })
      : null,
  );
  const metadataPending =
    canReadFiles && targetPath !== null && !metadata.isSuccess && metadata.error === null;
  const directoryPath = metadata.data?.kind === "directory" ? targetPath : null;
  const [searchQuery, setSearchQuery] = useState("");
  const entriesQuery = useFileTreeEntries({
    environmentId,
    cwd: canReadFiles ? directoryPath : null,
    searchQuery,
  });
  const [modeOverride, setModeOverride] = useState<{
    readonly path: string;
    readonly mode: FileViewMode;
  } | null>(null);
  const [textSelectionPath, setTextSelectionPath] = useState<string | null>(null);
  const [fullScreenPreview, setFullScreenPreview] = useState<FilePreviewSource | null>(null);
  const kinds = workspaceFileKinds(relativePath);
  const resolvedActiveMode = resolveFileViewMode({
    kinds,
    relativePath,
    override: modeOverride,
    targetLine,
  });
  // Metadata is needed only to distinguish directories; file contents can load concurrently.
  const needsFileContents = needsWorkspaceFileContents({
    relativePath,
    metadataKind: metadata.data?.kind,
    activeMode: resolvedActiveMode,
  });
  const fileText = useWorkspaceFileText({
    environmentId,
    threadId,
    cwd,
    relativePath,
    targetPath,
    canReadFiles,
    canReadLinkedFile,
    needsFileContents,
    sizeBytes: metadata.data?.byteLength ?? 0,
  });
  const fileContents = fileText.contents;
  const fileTruncated = fileText.truncated;
  const preview = useWorkspaceFilePreview({
    environmentId,
    threadId,
    cwd,
    relativePath,
    kinds,
    isFile: !metadataPending && directoryPath === null,
  });
  const canSelectText =
    resolvedActiveMode === "source" &&
    fileContents !== null &&
    // One selectable view lays out the whole text; past the 1 MB preview that stalls.
    fileContents.length <= 1024 * 1024;
  const selectingText = canSelectText && textSelectionPath === relativePath;
  usePreventRemove(selectingText, ({ data }) => {
    setTextSelectionPath(null);
    // The re-dispatched action skips this guard, so "Return to chat" still leaves in one tap.
    if (data.action.type !== "GO_BACK" && data.action.type !== "POP") {
      navigation.dispatch(data.action);
    }
  });
  const canQuoteLines =
    threadId !== null &&
    resolvedActiveMode === "source" &&
    relativePath !== null &&
    fileContents !== null &&
    !selectingText;
  const sourceCommentData = useMemo(() => {
    if (!canQuoteLines || relativePath === null || fileContents === null) {
      return {
        commentTargetsByRowId: new Map(),
        rowIdByCommentLineId: new Map(),
      };
    }
    return buildNativeSourceCommentData(
      relativePath,
      prepareSourceFileDocument(fileContents).lines,
    );
  }, [canQuoteLines, fileContents, relativePath]);
  const fileSelectionSection = useMemo(
    () =>
      canQuoteLines && relativePath !== null && fileContents !== null
        ? {
            id: `file:${relativePath}`,
            title: FILE_COMMENT_SECTION_TITLE,
            diff: fileContents,
          }
        : null,
    [canQuoteLines, fileContents, relativePath],
  );
  const [quotedToastCount, setQuotedToastCount] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-dismisses the quote confirmation toast after a short delay
  useEffect(() => {
    if (quotedToastCount === 0) return;
    const timer = setTimeout(() => setQuotedToastCount(0), 2200);
    return () => clearTimeout(timer);
  }, [quotedToastCount]);
  const commentSelection = useReviewCommentSelectionController({
    ...(environmentId === null ? {} : { environmentId }),
    ...(threadId === null ? {} : { threadId }),
    selectedSection: fileSelectionSection,
    nativeReviewDiffData: sourceCommentData,
    selectionMode: "file",
    onQuoted: () => setQuotedToastCount((count) => count + 1),
  });

  const handleSelectFile = (path: string) => {
    const segments = selectedFileSegments(cwd, directoryPath, path);
    // A draft has no thread. `ThreadFile` would stringify null and then wait forever for a
    // thread to resolve, so a draft stays on its own route and carries its workspace along.
    if (threadId === null) {
      navigation.dispatch(
        StackActions.push("NewTaskFile", {
          environmentId: String(environmentId),
          ...(cwd === null ? {} : { cwd }),
          projectName,
          path: segments,
        }),
      );
      return;
    }
    const destination = {
      environmentId: String(environmentId),
      threadId: String(threadId),
      path: segments,
    };
    if (directoryPath !== null) navigation.dispatch(StackActions.push("ThreadFile", destination));
    else navigation.navigate("ThreadFile", destination);
  };
  const renderInspector = () =>
    canReadFiles && fileInspector.supported && environmentId !== null && cwd !== null ? (
      <ThreadFileNavigatorPane
        cwd={directoryPath ?? cwd}
        environmentId={environmentId}
        projectName={directoryPath ?? projectName}
        selectedPath={
          directoryPath === null && relativePath !== null ? projectEntryPath(relativePath) : null
        }
        onSelectFile={(path) => {
          if (directoryPath !== null) entriesQuery.selectPath(path);
          handleSelectFile(path);
        }}
      />
    ) : undefined;
  const inspector = fileInspector.supported ? (
    <Inspector
      content={{
        active: "files",
        resetKeys: [threadId, cwd],
        panes: [{ key: "files", render: renderInspector }],
      }}
    />
  ) : null;
  const withInspector = (content: ReactNode) => (
    <>
      {inspector}
      {content}
    </>
  );

  const { actions: fileMenuActions, saved: mediaSaved } = useFileMenuActions({
    relativePath,
    cwd,
    environmentId,
    kinds,
    activeMode: resolvedActiveMode,
    onSelectMode: (mode) => {
      if (relativePath !== null) setModeOverride({ path: relativePath, mode });
    },
    canSelectText,
    selectingText,
    onToggleTextSelection: () => setTextSelectionPath(selectingText ? null : relativePath),
    mediaSource: preview.mediaSource,
    fileContents,
    fileTruncated,
    previewUri: preview.uri,
    assetPreviewUri: preview.assetUri,
    assetResource: preview.asset.resource,
    refreshAsset: preview.asset.refresh,
    onOpenFullScreen: setFullScreenPreview,
    onReloadPreview: preview.reload,
  });

  const handleReturnToThread = () => {
    if (environmentId !== null && threadId !== null) {
      const { action, revealInspector } = fileReturnToThread(navigation.getState(), {
        environmentId: String(environmentId),
        threadId: String(threadId),
      });
      navigation.dispatch(action);
      // The split keeps its inspector params, so its reveal effect won't undo "Hide file navigator".
      if (revealInspector) showInspector();
    }
  };
  const handleBack = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    handleReturnToThread();
  };

  const gate = fileScreenGate(gt, {
    environmentId,
    threadPending: threadId !== null && selectedThread === null,
    canRead: canReadFiles || canReadLinkedFile,
    isPending: fileAccess.isPending,
    error: fileAccess.error,
    cwd,
    relativePath,
    metadataPending,
    onBack: handleBack,
  });
  if (!gate.ready) return withInspector(gate.screen);
  if (directoryPath !== null) {
    return withInspector(
      <WorkspaceTreeView
        className="flex-1 bg-sheet"
        title={directoryPath}
        treeKey={JSON.stringify([environmentId, directoryPath])}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        entriesQuery={entriesQuery}
        onBack={handleBack}
        onSelectFile={handleSelectFile}
      />,
    );
  }

  const displayedPath = fileText.resolvedPath ?? gate.relativePath;
  const headerSubtitle = fileHeaderSubtitle(projectName, projectEntryPath(displayedPath));

  return withInspector(
    <View className="flex-1 bg-sheet">
      <FileHeader
        title={basename(displayedPath)}
        subtitle={headerSubtitle}
        activeMode={resolvedActiveMode}
        fileInspectorSupported={canReadFiles && fileInspector.supported}
        onBack={handleBack}
        onReturnToThread={handleReturnToThread}
        actions={fileMenuActions}
      />
      <ScreenContent>
        <FileContent
          key={JSON.stringify([environmentId, cwd, relativePath, preview.revision])}
          activeMode={resolvedActiveMode}
          cwd={gate.cwd}
          environmentId={gate.environmentId}
          preview={preview}
          fileContents={fileContents}
          fileError={fileText.error}
          initialLine={targetLine}
          relativePath={displayedPath}
          threadId={threadId}
          truncated={fileTruncated}
          selectable={selectingText}
          selectedRowIds={canQuoteLines ? commentSelection.selectedRowIds : undefined}
          onPressLine={
            canQuoteLines
              ? ({ rowId, gesture }) => commentSelection.pressLine(rowId, gesture)
              : undefined
          }
          onRefresh={fileText.refresh}
        />
        {canQuoteLines ? (
          <ReviewSelectionActionBar
            bottomInset={insets.bottom}
            action={commentSelection.selectionAction}
            onClear={commentSelection.clearSelection}
          />
        ) : null}
      </ScreenContent>
      <FilePreviewModal
        source={fullScreenPreview}
        onRequestClose={() => setFullScreenPreview(null)}
      />
      {quotedToastCount > 0 ? (
        <View
          pointerEvents="none"
          className="absolute inset-x-6 z-50"
          style={{ bottom: insets.bottom + 12 }}
        >
          <Toast message={gt`Quoted in draft`} singleLine />
        </View>
      ) : Platform.OS === "ios" && mediaSaved ? (
        <View
          pointerEvents="none"
          className="absolute inset-x-6 z-50"
          style={{ bottom: insets.bottom + 12 }}
        >
          <Toast message={gt`Saved to Photos`} singleLine />
        </View>
      ) : null}
    </View>,
  );
}
