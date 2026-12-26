import { useAtomValue } from "@effect/atom-react";
import { useRoute, type RouteProp } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { useMessages } from "gt-react-native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  EnvironmentThreadOutline,
  ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import * as Atom from "effect/reactivity/Atom";
import { scopedThreadKey } from "../lib/scopedEntities";
import { useProject, useQuietThreadShell } from "./entities";
import { environmentThreadDetails } from "./threads";
import {
  resolvePendingThreadCreation,
  pendingThreadCreationOutcomesAtom,
  pendingThreadCreationShell,
  selectThreadCreationDetail,
  type PendingThreadCreation,
} from "./pending-thread-creation";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "./use-remote-environment-registry";
import { useThreadOutboxMessages } from "./use-thread-outbox";
import { threadDetailToShell } from "./thread-detail-to-shell";

type ThreadSelectionRouteParams = {
  readonly environmentId?: string | string[];
  readonly threadId?: string | string[];
};

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

const EMPTY_THREAD_OUTLINE_ATOM = Atom.make<EnvironmentThreadOutline | null>(null).pipe(
  Atom.withLabel("mobile-thread-selection-outline:empty"),
);
const EMPTY_DETAIL_SHELL_ATOM = Atom.make<ReturnType<typeof threadDetailToShell> | null>(null).pipe(
  Atom.withLabel("mobile-thread-selection-detail-shell:empty"),
);

function useThreadDetailShell(ref: ScopedThreadRef | null) {
  const environmentId = ref?.environmentId;
  const selectDetailShell = useMemo(
    () => (structure: ThreadStructure | null) =>
      environmentId !== undefined && structure !== null
        ? threadDetailToShell(environmentId, structure)
        : null,
    [environmentId],
  );
  return useAtomValue(
    ref === null
      ? EMPTY_DETAIL_SHELL_ATOM
      : environmentThreadDetails.structureValueAtom(ref, selectDetailShell),
  );
}

function useResolvedThreadSelection(params: ThreadSelectionRouteParams | undefined) {
  const resolve = useMessages();
  const routeParams = params ?? {};
  const routeEnvironmentId = firstRouteParam(routeParams.environmentId);
  const routeThreadId = firstRouteParam(routeParams.threadId);
  // Retain the last complete thread ref while closing routes drop params.
  const [lastRouteThreadRef, setLastRouteThreadRef] = useState<ScopedThreadRef | null>(null);
  if (
    routeEnvironmentId !== null &&
    routeThreadId !== null &&
    (lastRouteThreadRef?.environmentId !== routeEnvironmentId ||
      lastRouteThreadRef.threadId !== routeThreadId)
  ) {
    setLastRouteThreadRef({
      environmentId: EnvironmentId.make(routeEnvironmentId),
      threadId: ThreadId.make(routeThreadId),
    });
  }
  const selectedThreadRef =
    routeEnvironmentId !== null && routeThreadId !== null
      ? lastRouteThreadRef?.environmentId === routeEnvironmentId &&
        lastRouteThreadRef.threadId === routeThreadId
        ? lastRouteThreadRef
        : {
            environmentId: EnvironmentId.make(routeEnvironmentId),
            threadId: ThreadId.make(routeThreadId),
          }
      : lastRouteThreadRef;
  const selectedThreadShell = useQuietThreadShell(selectedThreadRef);
  const selectedThreadKey =
    selectedThreadRef === null
      ? null
      : scopedThreadKey(selectedThreadRef.environmentId, selectedThreadRef.threadId);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const creationOutcome = useAtomValue(pendingThreadCreationOutcomesAtom);
  const { pendingCreation, detailRef: selectedThreadDetailRef } = selectThreadCreationDetail({
    threadRef: selectedThreadRef,
    threadKey: selectedThreadKey,
    queuedMessagesByThreadKey,
    outcomes: creationOutcome,
  });
  const [previousCreation, setPreviousCreation] = useState<PendingThreadCreation | null>(null);
  const needsDetail =
    selectedThreadShell === null || pendingCreation !== null || previousCreation !== null;
  const selectedThreadDetail =
    useAtomValue(
      needsDetail && selectedThreadDetailRef !== null
        ? environmentThreadDetails.threadOutlineAtom(selectedThreadDetailRef)
        : EMPTY_THREAD_OUTLINE_ATOM,
    )?.projection ?? null;
  // Run status and row counts come from the rows; held while equal so tool updates skip this screen.
  const selectedThreadDetailShell = useThreadDetailShell(
    needsDetail ? selectedThreadDetailRef : null,
  );
  const selectedThread =
    selectedThreadShell ??
    selectedThreadDetailShell ??
    (pendingCreation !== null
      ? pendingThreadCreationShell(pendingCreation.message, resolve)
      : null);
  const resolvedCreation = resolvePendingThreadCreation({
    threadKey: selectedThreadKey,
    pending: pendingCreation,
    previous: previousCreation,
    detail: selectedThreadDetail,
  });
  // Compare pendingCreation contents; new render-time objects would otherwise continually set state.
  const creationUnchanged =
    resolvedCreation === previousCreation ||
    (resolvedCreation !== null &&
      previousCreation !== null &&
      resolvedCreation.message === previousCreation.message &&
      resolvedCreation.outcome === previousCreation.outcome);
  if (!creationUnchanged) {
    setPreviousCreation(resolvedCreation);
  }
  const selectedThreadCreation = creationUnchanged ? previousCreation : resolvedCreation;
  const selectedProjectRef: ScopedProjectRef | null =
    selectedThread === null
      ? null
      : {
          environmentId: selectedThread.environmentId,
          projectId: selectedThread.projectId,
        };
  const selectedThreadProject = useProject(selectedProjectRef);
  const selectedEnvironmentId = selectedThread?.environmentId ?? null;
  const selectedEnvironmentConnection = useSavedRemoteConnection(selectedEnvironmentId);
  const selectedEnvironmentRuntime = useRemoteEnvironmentRuntime(selectedEnvironmentId);

  return {
    selectedThreadRef,
    selectedThread,
    /** Whether the shell rows hold the thread; `selectedThread` can also come from its detail. */
    selectedThreadListed: selectedThreadShell !== null,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadProject,
    selectedEnvironmentConnection,
    selectedEnvironmentRuntime,
  };
}

type ThreadSelectionState = ReturnType<typeof useResolvedThreadSelection>;

export function useThreadSelection(): ThreadSelectionState {
  const route = useRoute<RouteProp<Record<string, ThreadSelectionRouteParams | undefined>>>();
  return useResolvedThreadSelection(route.params);
}
