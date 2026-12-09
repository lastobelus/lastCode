import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import type { ComponentProps } from "react";
import { useOpenThreadFamily } from "~/components/ThreadRouteView";
import SideThreadPane from "~/components/chat/SideThreadPane";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useEnvironmentShellStatus } from "~/state/shell";
import { useEnvironmentThread } from "~/state/threads";
import { isThreadRouteSnapshotAuthoritative, resolveThreadRouteRenderState } from "~/threadRoutes";
import { ConnectedReadOnlyThreadPane } from "./ConnectedReadOnlyThreadPane";
import {
  usePanelThreadIdentity,
  usePanelThreadVisibility,
  usePublishPanelThreadIdentity,
} from "./panelThreadIdentity";

export function LastCodeThreadPanelSurface({
  visible,
  ...pane
}: ComponentProps<typeof SideThreadPane> & { readonly visible: boolean }) {
  const gt = useGT();
  const threadRef = scopeThreadRef(pane.parentRef.environmentId, pane.surface.threadId);
  const shell = useQuietThreadShell(threadRef);
  const fallback = usePanelThreadIdentity(threadRef);
  const knownKind = sideThreadKindOf(shell ?? fallback);
  const denied = useEnvironmentScopeDenied(threadRef.environmentId, AuthOrchestrationReadScope);
  const visibility = usePanelThreadVisibility(threadRef, shell !== null);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  const readDetail =
    visible && !denied && shell?.deletedAt == null && knownKind === null && visibility !== "hidden";
  const detail = useEnvironmentThread(
    readDetail ? threadRef.environmentId : null,
    readDetail ? threadRef.threadId : null,
  );
  const cachedProjection = Option.getOrNull(detail.data);
  const kind = sideThreadKindOf(shell ?? cachedProjection?.thread ?? fallback);
  useOpenThreadFamily(
    threadRef,
    visible && !denied && bootstrapComplete && shell === null && kind === null,
  );
  const projection = detail.authorization === "allowed" ? cachedProjection : null;
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: detail,
    draftThreadExists: false,
  });
  const unavailable =
    denied ||
    visibility === "hidden" ||
    detail.authorization === "denied" ||
    renderState === "missing" ||
    detail.status === "deleted" ||
    cachedProjection?.thread.deletedAt != null;
  usePublishPanelThreadIdentity(
    threadRef,
    kind !== null
      ? (shell ?? cachedProjection?.thread)
      : unavailable || visibility === "unlisted"
        ? null
        : (shell ?? projection?.thread),
  );

  if (kind !== null) return <SideThreadPane {...pane} />;
  if (unavailable) {
    return (
      <p className="p-3 text-xs text-muted-foreground" role="status">
        <T>This thread is no longer available.</T>
      </p>
    );
  }
  if (!visible) return null;
  if (projection === null || visibility === "unlisted") {
    return (
      <p className="p-3 text-xs text-muted-foreground" role="status">
        {Option.isSome(detail.error) ? detail.error.value : gt`Loading the thread…`}
      </p>
    );
  }
  return (
    <ConnectedReadOnlyThreadPane
      threadRef={threadRef}
      projection={projection}
      history={detail.history}
    />
  );
}
