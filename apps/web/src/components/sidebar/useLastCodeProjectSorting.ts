import { useRef } from "react";
import {
  closestCorners,
  pointerWithin,
  PointerSensor,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
} from "@dnd-kit/core";
import { useClientSetting } from "../../hooks/useSettings";
import { useUiStateStore } from "../../uiStateStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
/** Own one collection's drag session; reorder exact physical members of logical groups. */
export function useLastCodeProjectSorting(
  projects: readonly SidebarProjectSnapshot[],
  orderedProjectKeys: readonly string[],
) {
  const manual = useClientSetting("sidebarProjectSortOrder") === "manual";
  const dragInProgressRef = useRef(false);
  const suppressProjectClickAfterDragRef = useRef(false);
  const suppressProjectClickForContextMenuRef = useRef(false);
  const gestures = {
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    suppressProjectClickForContextMenuRef,
  };
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const collisionDetection = ((args) => {
    const collisions = pointerWithin(args);
    return collisions.length > 0 ? collisions : closestCorners(args);
  }) satisfies CollisionDetection;
  const onDragStart = () => {
    if (!manual) return;
    dragInProgressRef.current = true;
    suppressProjectClickAfterDragRef.current = true;
  };
  const onDragEnd = (event: DragEndEvent) => {
    dragInProgressRef.current = false;
    if (!manual) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeProject = projects.find((project) => project.projectKey === active.id);
    const overProject = projects.find((project) => project.projectKey === over.id);
    if (!activeProject || !overProject) return;
    useUiStateStore.setState((state) => ({
      projectOrder: reorderLastCodeProjects(
        state.projectOrder,
        orderedProjectKeys,
        activeProject.memberProjects.map((member) => member.physicalProjectKey),
        overProject.memberProjects.map((member) => member.physicalProjectKey),
      ),
    }));
  };
  const onDragCancel = () => {
    dragInProgressRef.current = false;
  };
  return { manual, gestures, sensors, collisionDetection, onDragStart, onDragEnd, onDragCancel };
}

function reorderLastCodeProjects(
  previousProjectOrder: string[],
  currentProjectOrder: readonly string[],
  draggedProjectIds: readonly string[],
  targetProjectIds: readonly string[],
): string[] {
  if (draggedProjectIds.length === 0) {
    return previousProjectOrder;
  }
  const draggedSet = new Set(draggedProjectIds);
  const targetSet = new Set(targetProjectIds);
  if (draggedProjectIds.every((id) => targetSet.has(id))) {
    return previousProjectOrder;
  }

  const originalTargetIndex = currentProjectOrder.findIndex((id) => targetSet.has(id));
  if (originalTargetIndex < 0) {
    return previousProjectOrder;
  }

  const projectOrder = [...currentProjectOrder];

  const removed: string[] = [];
  let draggedBeforeTarget = 0;
  for (let i = projectOrder.length - 1; i >= 0; i--) {
    if (draggedSet.has(projectOrder[i]!)) {
      removed.unshift(projectOrder.splice(i, 1)[0]!);
      if (i < originalTargetIndex) {
        draggedBeforeTarget++;
      }
    }
  }
  if (removed.length === 0) {
    return previousProjectOrder;
  }

  const insertIndex = originalTargetIndex - Math.max(0, draggedBeforeTarget - 1);
  projectOrder.splice(insertIndex, 0, ...removed);
  return projectOrder;
}
