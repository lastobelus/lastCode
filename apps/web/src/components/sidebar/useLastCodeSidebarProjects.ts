import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useProjects, useThreadShells } from "../../state/entities";
import { useClientSettings, useClientSetting } from "../../hooks/useSettings";
import { useUiStateStore, legacyProjectCwdPreferenceKey } from "../../uiStateStore";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { orderItemsByPreferredIds } from "../Sidebar.logic";
import {
  createLastCodeSidebarProjectLookup,
  indexLastCodeSidebarThreads,
  sortLastCodeSidebarProjects,
  TEMPORARY_PROJECTS_SECTION_KEY,
} from "./lastcodeSidebarProjects";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  discoverableProjects,
  isTemporaryProject,
} from "@t3tools/client-runtime/state/temporary-projects";
import { useMessages } from "gt-react";
import { useLastCodeHiddenThreadKeys } from "./useLastCodeHiddenThreadKeys";

interface ProjectEnvironments {
  primaryEnvironmentId: EnvironmentId | null;
  scratchWorkspaceRootsByEnvironmentId: ReadonlyMap<EnvironmentId, string>;
  environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  desktopLocalEnvironmentIds: ReadonlySet<EnvironmentId>;
  wslEnvironmentIds: ReadonlySet<EnvironmentId>;
}
/** Collection-only entity selectors and derivation; rows keep their own project-local projections. */
export function useLastCodeSidebarProjects(
  environments: ProjectEnvironments,
  showTemporary: boolean,
) {
  const messages = useMessages();
  const projects = useProjects();
  const threads = useThreadShells();
  const preferredIds = useUiStateStore((state) => state.projectOrder);
  const settings = useClientSettings(selectProjectGroupingSettings);
  const sortOrder = useClientSetting("sidebarProjectSortOrder");
  const orderedProjects = orderItemsByPreferredIds({
    items: projects,
    preferredIds,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const {
    primaryEnvironmentId,
    scratchWorkspaceRootsByEnvironmentId,
    environmentLabelById,
    desktopLocalEnvironmentIds,
    wslEnvironmentIds,
  } = environments;
  const projectGrouping = {
    settings,
    primaryEnvironmentId,
    resolveMessage: messages,
    resolveEnvironmentLabel: (id: EnvironmentId) => environmentLabelById.get(id) ?? null,
    isDesktopLocalEnvironment: (id: EnvironmentId) => desktopLocalEnvironmentIds.has(id),
    isWslEnvironment: (id: EnvironmentId) => wslEnvironmentIds.has(id),
  };
  const visibleProjects = discoverableProjects(orderedProjects, false);
  const groups = buildSidebarProjectSnapshots({
    ...projectGrouping,
    projects: visibleProjects,
    scratchWorkspaceRootsByEnvironmentId,
  });
  const temporaryGroups = buildSidebarProjectSnapshots({
    ...projectGrouping,
    projects: orderedProjects.filter(isTemporaryProject),
    groupScratchProjects: false,
  });
  const representative = temporaryGroups[0];
  const temporarySection = representative
    ? {
        ...representative,
        projectKey: TEMPORARY_PROJECTS_SECTION_KEY,
        memberProjects: temporaryGroups.flatMap((group) => group.memberProjects),
        memberProjectRefs: temporaryGroups.flatMap((group) => group.memberProjectRefs),
      }
    : null;
  const temporaryKeys = new Set(temporarySection?.memberProjectRefs.map(scopedProjectKey));
  const lookup = createLastCodeSidebarProjectLookup(visibleProjects, groups);
  const resolveProjectKey: typeof lookup = (ref) =>
    temporaryKeys.has(scopedProjectKey(ref)) ? TEMPORARY_PROJECTS_SECTION_KEY : lookup(ref);
  const hiddenThreadKeys = useLastCodeHiddenThreadKeys(threads);
  const index = indexLastCodeSidebarThreads(threads, resolveProjectKey, hiddenThreadKeys);
  const sortedProjects = sortLastCodeSidebarProjects(groups, threads, resolveProjectKey, sortOrder);
  let pickerProjects = sortedProjects;
  if (showTemporary && temporarySection) {
    const pickerGroups = buildSidebarProjectSnapshots({
      ...projectGrouping,
      projects: orderedProjects,
      scratchWorkspaceRootsByEnvironmentId,
    });
    pickerProjects = sortLastCodeSidebarProjects(
      pickerGroups,
      threads,
      createLastCodeSidebarProjectLookup(orderedProjects, pickerGroups),
      sortOrder,
    );
  }
  const orderedProjectKeys = orderedProjects.map(getProjectOrderKey);
  return {
    sortedProjects,
    pickerProjects,
    temporarySection,
    orderedProjectKeys,
    resolveProjectKey,
    index,
  };
}
