import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { type HistoryState, useParams, useRouter } from "@tanstack/react-router";

import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { readLocalApi } from "../../localApi";
import { queueSidebarFileDrop } from "../../sidebarPendingFileDropStore";
import { useProjects } from "../../state/entities";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { SidebarDraftBlock, useDraftTerminalLabels, useSidebarDrafts } from "./SidebarDraftBlock";
import { buildDraftActionMenuItems } from "../threadActionMenu.logic";
import { SidebarMenu, useSidebar } from "../ui/sidebar";
import { resolveSidebarRowLayout } from "./sidebarRowLayout";

// Keep invested drafts reachable on either project-tree sidebar. Its own
// subscriptions isolate composer updates from the project list.
export function ProjectSidebarDraftList() {
  const projects = useProjects();
  const { copyToClipboard } = useCopyToClipboard({ target: namedClipboardTarget("draft details") });
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const rowLayout = resolveSidebarRowLayout(storedRowLayout);
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const terminalLabels = useDraftTerminalLabels();
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, routeDraftId, terminalLabels);
  // The legacy list has no grouped display names on draft rows; the
  // project's own title is what its header shows for local projects.
  const projectTitleByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const navigateToDraft = (draftId: DraftId, state?: HistoryState) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/draft/$draftId",
      params: { draftId },
      ...(state ? { state } : {}),
    });
  };
  const handleDraftFileDrop = (draftId: DraftId, files: File[]) =>
    queueSidebarFileDrop(
      router,
      router.buildLocation({ to: "/draft/$draftId", params: { draftId } }).pathname,
      draftId,
      files,
      (state) => navigateToDraft(draftId, state),
    );
  const handleDraftContextMenu = (draftId: DraftId, position: { x: number; y: number }) => {
    void (async () => {
      const api = readLocalApi();
      const session = useComposerDraftStore.getState().getDraftSession(draftId);
      if (!api || !session || session.promotedTo) return;
      const workspacePath =
        session.worktreePath ??
        projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          buildDraftActionMenuItems({
            hasPath: Boolean(workspacePath),
            hasBranch: Boolean(session.branch),
            hasProject: false,
          }),
          position,
        ),
      );
      if (clicked._tag === "Failure") return;
      switch (clicked.value) {
        case "copy-path":
          if (workspacePath) copyToClipboard(workspacePath);
          return;
        case "copy-branch":
          if (session.branch) copyToClipboard(session.branch);
          return;
        case "discard": {
          // Sending can promote the draft while its menu is open.
          const current = useComposerDraftStore.getState().getDraftSession(draftId);
          if (current && !current.promotedTo) discardComposerDraft(draftId);
          return;
        }
      }
    })();
  };
  return (
    <SidebarMenu>
      <SidebarDraftBlock
        layout={rowLayout}
        projectByKey={projectByKey}
        projectDisplayNameByKey={projectTitleByKey}
        draftIds={draftIds}
        routeDraftComposer={routeDraftComposer}
        terminalLabels={terminalLabels}
        jumpLabelByDraftId={null}
        routeDraftId={routeDraftId}
        onNavigateToDraft={navigateToDraft}
        onDraftContextMenu={handleDraftContextMenu}
        onFileDropDraft={handleDraftFileDrop}
      />
    </SidebarMenu>
  );
}
