import { useCallback, useEffect, useRef, useState } from "react";

import {
  acknowledgeComposerNativeEvent,
  assumeComposerControlledState,
  isComposerNativeEcho,
  pruneAcknowledgedComposerNativeEvents,
  resolveComposerControlledEventCount,
  type ComposerNativeEventSnapshot,
} from "./composerEditorRevision";
import type { ComposerEditorSelection } from "./T3ComposerEditor.types";

export interface NativeEditorEventPayload {
  readonly value: string;
  readonly selection: ComposerEditorSelection;
  readonly eventCount: number;
}

/** Tracks which native editor events the controlled value acknowledges and stamps the next payload. */
export function useNativeComposerRevision(
  value: string,
  selection: ComposerEditorSelection | undefined,
  tokensJson: string,
) {
  const mostRecentEventCountRef = useRef(0);
  const [mostRecentEventCount, setMostRecentEventCount] = useState(0);
  const [, forceNativeEventRender] = useState(0);
  // Start history empty so restored drafts or recycled views receive a non-echo controlled payload.
  const nativeEventSnapshotsRef = useRef<ComposerNativeEventSnapshot[]>([]);
  // Every render resolves against the snapshot history, so a render whose
  // (value, selection) lags the acknowledged native state is stamped behind
  // the native revision and rejected by the editor instead of re-applying a
  // stale caret or stale text mid-typing.
  /* oxlint-disable react/refs -- Native controlled edits must reconcile against the last acknowledged native event before sending the next payload. */
  const controlledEventCount = resolveComposerControlledEventCount(
    value,
    selection ?? null,
    mostRecentEventCount,
    nativeEventSnapshotsRef.current,
  );
  const acknowledgesLatestNativeEvent = isComposerNativeEcho(
    value,
    selection ?? null,
    mostRecentEventCount,
    nativeEventSnapshotsRef.current,
  );
  /* oxlint-enable react/refs */
  const isNativeEcho =
    controlledEventCount === mostRecentEventCount && acknowledgesLatestNativeEvent;
  const controlledDocumentJson = JSON.stringify({
    value,
    selection: isNativeEcho ? null : (selection ?? null),
    tokensJson,
    mostRecentEventCount: controlledEventCount,
    isNativeEcho,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes native editor event snapshots once a committed payload acknowledges them
  useEffect(() => {
    if (!acknowledgesLatestNativeEvent) return;
    nativeEventSnapshotsRef.current = pruneAcknowledgedComposerNativeEvents(
      nativeEventSnapshotsRef.current,
      mostRecentEventCount,
    );
  }, [acknowledgesLatestNativeEvent, mostRecentEventCount, nativeEventSnapshotsRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the committed controlled payload as the native editor's assumed state
  useEffect(() => {
    // Newer native events make this payload stale; do not record it as applied.
    if (isNativeEcho || controlledEventCount !== mostRecentEventCountRef.current) return;
    nativeEventSnapshotsRef.current = assumeComposerControlledState(
      nativeEventSnapshotsRef.current,
      controlledEventCount,
      value,
    );
  }, [
    value,
    controlledEventCount,
    isNativeEcho,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Every changed native payload, including selection-only changes, must update the assumed native snapshot.
    controlledDocumentJson,
    nativeEventSnapshotsRef,
  ]);
  const commitNativeEvent = useCallback(
    <Payload extends NativeEditorEventPayload>(
      payload: Payload,
      publish: (payload: Payload) => void,
    ) => {
      const acknowledgedEventCount = acknowledgeComposerNativeEvent(
        mostRecentEventCountRef.current,
        payload.eventCount,
      );
      if (acknowledgedEventCount === null) return;
      mostRecentEventCountRef.current = acknowledgedEventCount;
      nativeEventSnapshotsRef.current.push({
        eventCount: acknowledgedEventCount,
        value: payload.value,
        selection: payload.selection,
      });
      publish(payload);
      setMostRecentEventCount(acknowledgedEventCount);
      forceNativeEventRender((sequence) => sequence + 1);
    },
    [nativeEventSnapshotsRef],
  );
  return { controlledDocumentJson, commitNativeEvent };
}
