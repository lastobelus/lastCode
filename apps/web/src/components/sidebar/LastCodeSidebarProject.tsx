import { LastCodeProjectRenameDialog } from "./LastCodeProjectRenameDialog";
import { LastCodeProjectGroupingDialog } from "./LastCodeProjectGroupingDialog";
import { useContext } from "react";
import { ReadyMatchesContext } from "../../lastcode/openDocket/sidebar/readyAsks";

import { useClientSetting } from "../../hooks/useSettings";
import type { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../../uiStateStore";
import { LastCodeProjectHeader, type LastCodeProjectDragHandle } from "./LastCodeProjectHeader";
import {
  lastCodeProjectExpansionPreferenceKeys,
  type LastCodeProjectDragGestures,
} from "./useLastCodeProjectHeaderGestures";
import { useLastCodeProjectEnvironmentIcons } from "./useLastCodeProjectEnvironmentIcons";
import { useLastCodeProjectThreads } from "./useLastCodeProjectThreads";
import { useLastCodeThreadEditing } from "./useLastCodeThreadEditing";
import { useLastCodeThreadAnnotations } from "./useLastCodeThreadAnnotations";
import { useLastCodeThreadNavigation } from "./useLastCodeThreadNavigation";
import { useLastCodeProjectMenus } from "./useLastCodeProjectMenus";
import { createLastCodeThreadRowRenderer } from "./LastCodeThreadRow";
import { LastCodeProjectNewThread } from "./LastCodeProjectNewThread";
import type { indexLastCodeSidebarThreads } from "./lastcodeSidebarProjects";
import { LastCodeThreadList } from "./LastCodeThreadList";
interface Props {
  project: SidebarProjectSnapshot;
  threadIndex?: ReturnType<typeof indexLastCodeSidebarThreads> | undefined;
  activeThreadKey: string | null;
  listExpanded: boolean;
  onListExpandedChange: (projectKey: string, expanded: boolean) => void;
  jumpLabels: ReadonlyMap<string, string>;
  dragHandle: LastCodeProjectDragHandle | null;
  gestures: LastCodeProjectDragGestures;
  newThread: { handle: ReturnType<typeof useNewThreadHandler>; shortcutLabel: string | null };
  threadsOnly?: boolean;
}
/** Compose one logical project's focused projection, menus, editors and keyed family list. */
export function LastCodeSidebarProject(props: Props) {
  const { project, activeThreadKey, listExpanded, newThread } = props;
  const scale = useClientSetting("legacySidebarScale");
  const environments = useLastCodeProjectEnvironmentIcons(project);
  const preferenceKeys = lastCodeProjectExpansionPreferenceKeys(project);
  const projectExpanded = useUiStateStore((state) =>
    resolveProjectExpanded(state.projectExpandedById, preferenceKeys),
  );
  const filtered = useContext(ReadyMatchesContext) !== null;
  const expanded = props.threadsOnly || filtered || projectExpanded;
  const {
    threadsByKey,
    projectStatus,
    hiddenThreadStatus,
    familyProjection,
    olderSettled,
    latestThreadTimestamp,
  } = useLastCodeProjectThreads(
    project,
    activeThreadKey,
    expanded,
    listExpanded,
    props.threadIndex,
  );
  const editing = useLastCodeThreadEditing();
  const annotations = useLastCodeThreadAnnotations();
  const navigation = useLastCodeThreadNavigation(familyProjection.orderedThreadKeys);
  const projection = { familyProjection, hiddenThreadStatus };
  const { showProjectMenu, menus, renameDialog, groupingDialog } = useLastCodeProjectMenus(
    project,
    threadsByKey,
    editing.capabilities,
    annotations.actions,
    navigation.navigateToThread,
    newThread.handle,
  );
  const renderRow = createLastCodeThreadRowRenderer(
    props.threadsOnly ? null : project.workspaceRoot,
    activeThreadKey,
    props.jumpLabels,
    editing,
    navigation,
    menus,
    annotations.actions,
  );
  const { onListExpandedChange } = props;
  const onExpandedChange = (value: boolean) => onListExpandedChange(project.projectKey, value);
  return (
    <>
      {!props.threadsOnly && (
        <LastCodeProjectHeader
          project={project}
          expanded={expanded}
          expansionLocked={filtered}
          status={projectStatus}
          environments={environments}
          latestThreadTimestamp={latestThreadTimestamp}
          drag={{ manual: props.dragHandle !== null, handle: props.dragHandle }}
          gestures={props.gestures}
          showMenu={showProjectMenu}
        >
          <LastCodeProjectNewThread
            project={project}
            handleNewThread={newThread.handle}
            shortcutLabel={newThread.shortcutLabel}
          />
        </LastCodeProjectHeader>
      )}
      <LastCodeThreadList
        scale={scale}
        projectExpanded={expanded}
        projection={projection}
        {...(filtered ? {} : { olderSettled })}
        listExpanded={!filtered && listExpanded}
        onListExpandedChange={onExpandedChange}
        navigateToThread={navigation.navigateToThread}
        renderRow={renderRow}
      />
      {annotations.editor}
      <LastCodeProjectRenameDialog {...renameDialog} />
      <LastCodeProjectGroupingDialog {...groupingDialog} />
    </>
  );
}
