import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { harness, stub } = vi.hoisted(() => ({
  harness: {
    appBars: [] as Array<{
      menus?: Array<{
        items: Array<{ id: string; items?: Array<{ id: string; selected?: boolean }> }>;
      }>;
    }>,
  },
  stub: () => null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-svg", () => ({
  default: stub,
  Defs: stub,
  LinearGradient: stub,
  Rect: stub,
  Stop: stub,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: () => ({}), push: () => ({}) },
  useNavigation: () => ({ canGoBack: () => true, goBack: () => {}, dispatch: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => ({ _tag: "Initial" }) }));
vi.mock("@t3tools/client-runtime/state/filesystem", () => ({
  resolveFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => "session" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) =>
    atom === "metadata"
      ? { data: { kind: "file" }, error: null, isSuccess: true, failure: null }
      : { data: null, error: null, isSuccess: false, failure: null, refresh: async () => {} },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentConnection: () => ({ isReady: true, connection: null }),
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { fileMetadata: () => "metadata", readFile: () => "read" },
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { environmentId: "env" },
    selectedThreadProject: { title: "App", workspaceRoot: "/repo" },
  }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/repo" }),
}));
vi.mock("../../state/assets", () => ({
  useFreshAssetUrl: () => ({ _tag: "Initial" }),
  useUnloadedAssetUrl: (url: string | null) => ({ url, setLoaded: () => {} }),
}));
vi.mock("../../state/mediaActions", () => ({
  useMediaActions: () => ({ actions: [], saved: false }),
}));
vi.mock("../../state/lastcodeHostFileAccess", () => ({
  useHostFileAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: stub,
  useAdaptiveWorkspaceLayout: () => ({ toggleAuxiliaryPane: () => {} }),
  useWorkspacePaneState: () => ({
    fileInspector: { supported: false },
    panes: { auxiliaryPaneVisible: false },
  }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { codeWordBreak: false },
    setCodeWordBreak: () => {},
    themeAppearance: "dark",
  }),
}));
vi.mock("../threads/ThreadRouteScreen", () => ({ ThreadRouteScreen: stub }));
vi.mock("./workspaceFileAssetUrl", () => ({
  useWorkspaceFileAssetUrlState: (input: { relativePath: string | null }) =>
    input.relativePath === null
      ? { _tag: "Initial", resource: null, refresh: async () => null }
      : {
          _tag: "Success",
          url: `https://env.test/api/assets/token/${encodeURIComponent(input.relativePath)}`,
          resource: { _tag: "media-file", threadId: "thread", path: input.relativePath },
          refresh: async () => null,
        },
}));
vi.mock("./useFullFileText", () => ({
  MOBILE_FULL_FILE_MAX_BYTES: 1,
  useFullFileText: () => null,
}));
vi.mock("./useFileTreeEntries", () => ({ useFileTreeEntries: () => ({ refresh: () => {} }) }));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: (typeof harness.appBars)[number]) => {
    harness.appBars.push(props);
    return null;
  },
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
vi.mock("../review/ReviewSheet", () => ({ ReviewSelectionActionBar: stub }));
vi.mock("../review/useReviewCommentSelectionController", () => ({
  useReviewCommentSelectionController: () => ({
    selectedRowIds: [],
    selectionAction: null,
    pressLine: () => {},
    clearSelection: () => {},
  }),
}));
vi.mock("../../components/ui/Toast", () => ({ Toast: stub }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: stub }));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: stub }));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: stub }));
vi.mock("../../lib/attachmentDocument", () => ({
  attachmentTextAtom: () => null,
  noAttachmentText: null,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: () => {} }));
vi.mock("./DelimitedFilePreview", () => ({ DelimitedFilePreview: stub }));
vi.mock("./AudioFilePreview", () => ({ AudioFilePreview: stub }));
vi.mock("./EpubFilePreview", () => ({ EpubFilePreview: stub }));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: stub, FilePreviewNotice: stub }));
vi.mock("./FileMarkdownPreview", () => ({ FileMarkdownPreview: stub }));
vi.mock("./thread-file-navigator-pane", () => ({ ThreadFileNavigatorPane: stub }));
vi.mock("./FileTreeBrowser", () => ({ FileTreeBrowser: stub }));
vi.mock("./preload-workspace-file", () => ({ preloadWorkspaceFileContents: () => {} }));
vi.mock("./SourceFileSurface", () => ({ SourceFileSurface: stub }));
vi.mock("./WorkspaceFileImagePreview", () => ({ WorkspaceFileImagePreview: stub }));
vi.mock("./WorkspaceFilePreviewError", () => ({ WorkspaceFilePreviewError: stub }));
vi.mock("./WorkspaceFileVideoPreview", () => ({ WorkspaceFileVideoPreview: stub }));
vi.mock("./WorkspaceFileWebPreview", () => ({ WorkspaceFileWebPreview: stub }));

import { ThreadFileScreen } from "./ThreadFilesRouteScreen";

function renderFileMenu(path: readonly string[], line?: string) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  harness.appBars.length = 0;
  try {
    const route = {
      params: {
        environmentId: "env",
        threadId: "thread",
        path: [...path],
        ...(line === undefined ? {} : { line }),
      },
    };
    const props = { route } as unknown as Parameters<typeof ThreadFileScreen>[0];
    act(() => root.render(<ThreadFileScreen {...props} />));
    return harness.appBars.at(-1)?.menus?.[0]?.items ?? [];
  } finally {
    act(() => root.unmount());
    container.remove();
  }
}

function fileMenuIds(path: readonly string[]) {
  return renderFileMenu(path).map((item) => item.id);
}

function selectedMode(path: readonly string[], line?: string) {
  const modes = renderFileMenu(path, line).find((item) => item.id === "modes");
  return modes?.items?.find((item) => item.selected)?.id ?? null;
}

it.each([
  [
    ["src", "index.ts"],
    ["word-wrap", "copy-path"],
  ],
  [["README.md"], ["modes", "word-wrap", "copy-path"]],
  [["page.html"], ["modes", "copy-path", "open-browser", "refresh"]],
  [
    ["docs", "Invoice #42.pdf"],
    ["modes", "copy-path", "open-pdf", "open-browser", "refresh"],
  ],
  [["song.mp3"], ["copy-path", "refresh"]],
])("lists the file menu for %j in order", (path, expected) => {
  expect(fileMenuIds(path)).toEqual(expected);
});

it.each([
  [["README.md"], undefined, "source"],
  [["data.csv"], undefined, "preview"],
  [["data.csv"], "3", "source"],
  [["page.html"], "3", "preview"],
])("opens %j at line %s in %s mode", (path, line, expected) => {
  expect(selectedMode(path, line)).toBe(expected);
});
