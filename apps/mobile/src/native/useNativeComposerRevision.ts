import { useEffect, useRef, useState } from "react";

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

/** Stamps native edits at the last event the controlled value acknowledges. */
export function useNativeComposerRevision(
  value: string,
  selection: ComposerEditorSelection | undefined,
  tokensJson: string,
  dictationId: number | undefined,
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
  // A rebase can produce the same text as a previously rejected update, at a newer caret revision.
  const controlledEventCount =
    dictationId !== undefined
      ? mostRecentEventCount
      : resolveComposerControlledEventCount(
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
    dictationId === undefined &&
    controlledEventCount === mostRecentEventCount &&
    acknowledgesLatestNativeEvent;
  const controlledDocumentJson = JSON.stringify({
    value: value,
    selection: isNativeEcho ? null : (selection ?? null),
    tokensJson,
    mostRecentEventCount: controlledEventCount,
    dictationId,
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
  const assumedValue = value;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the committed controlled payload as the native editor's assumed state
  useEffect(() => {
    // Newer native events make this payload stale; do not record it as applied.
    if (isNativeEcho || controlledEventCount !== mostRecentEventCountRef.current) return;
    nativeEventSnapshotsRef.current = assumeComposerControlledState(
      nativeEventSnapshotsRef.current,
      controlledEventCount,
      assumedValue,
    );
  }, [
    assumedValue,
    controlledEventCount,
    isNativeEcho,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Every changed native payload, including selection-only changes, must update the assumed native snapshot.
    controlledDocumentJson,
    nativeEventSnapshotsRef,
  ]);
  const acceptNativeEvent = (event: NativeEditorEventPayload) => {
    const acknowledgedEventCount = acknowledgeComposerNativeEvent(
      mostRecentEventCountRef.current,
      event.eventCount,
    );
    if (acknowledgedEventCount === null) return null;
    mostRecentEventCountRef.current = acknowledgedEventCount;
    // The revision describes what native actually showed, before adding any pending transcript.
    nativeEventSnapshotsRef.current.push({
      eventCount: acknowledgedEventCount,
      value: event.value,
      selection: event.selection,
    });
    return acknowledgedEventCount;
  };
  const commitNativeEvent = (eventCount: number) => {
    setMostRecentEventCount(eventCount);
    forceNativeEventRender((sequence) => sequence + 1);
  };
  const hasPendingPaste = (pasteEventCount: number) =>
    pasteEventCount > mostRecentEventCountRef.current;
  return { controlledDocumentJson, acceptNativeEvent, commitNativeEvent, hasPendingPaste };
}
