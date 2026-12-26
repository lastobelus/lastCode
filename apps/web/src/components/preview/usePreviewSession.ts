import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewEvent, PreviewListResult } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { isElectron } from "~/env";
import {
  applyPreviewServerEvent,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
} from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

class PreviewSessionThreadKeyParseError extends Schema.TaggedError<PreviewSessionThreadKeyParseError>()(
  "PreviewSessionThreadKeyParseError",
  { threadKey: Schema.String },
) {
  override get message(): string {
    return `Invalid scoped preview thread key: ${this.threadKey}`;
  }
}

export const PREVIEW_SESSION_SYNC_IDLE_TTL_MS = 5 * 60_000;

export function createPreviewSessionSyncAtom<EList = unknown, EEvents = unknown>(deps: {
  readonly list: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  }) => Atom.Atom<AsyncResult.AsyncResult<PreviewListResult, EList>>;
  readonly events: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<PreviewEvent, EEvents>>;
  readonly idleTtlMs?: number;
}) {
  const idleTtlMs = deps.idleTtlMs ?? PREVIEW_SESSION_SYNC_IDLE_TTL_MS;
  return Atom.family((threadKey: string) => {
    const threadRef = parseScopedThreadKey(threadKey);
    if (threadRef === null) {
      throw new PreviewSessionThreadKeyParseError({ threadKey });
    }

    const sessionsAtom = deps.list({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    const eventsAtom = deps.events({
      environmentId: threadRef.environmentId,
      input: {},
    });

    return Atom.make((get) => {
      const hostAppliesEvents =
        isElectron && threadRef.environmentId === get(primaryEnvironmentIdAtom);
      let disposed = false;
      let reconciled = false;
      let eventsVersion = 0;

      const reconcileSessions = (result: Atom.Type<typeof sessionsAtom>) => {
        if (result.waiting || !AsyncResult.isSuccess(result)) return;
        const currentEpoch = readThreadPreviewState(threadRef).serverEpoch;
        // The desktop host owns epoch changes, including when a retired query finishes late.
        // Other environments adopt their new epoch from the completed thread list.
        if (
          hostAppliesEvents &&
          currentEpoch !== null &&
          result.value.serverEpoch !== currentEpoch
        ) {
          return;
        }
        reconcilePreviewServerSessions(threadRef, result.value);
        if (!readThreadPreviewState(threadRef).listLoaded) {
          // An event overtook the initial list; retry before using the partial index for surface cleanup.
          queueMicrotask(() => {
            if (!disposed) get.refresh(sessionsAtom);
          });
        }
      };

      const applyLatestEvent = (
        result: Atom.Type<typeof eventsAtom>,
        options: { replay?: boolean } = {},
      ) => {
        if (!AsyncResult.isSuccess(result) || result.value.threadId !== threadRef.threadId) return;
        const currentEpoch = readThreadPreviewState(threadRef).serverEpoch;
        if (currentEpoch !== null && currentEpoch !== result.value.serverEpoch) {
          get.refresh(sessionsAtom);
          return;
        }
        // The persistent host already applies this desktop's primary-server events.
        if (!hostAppliesEvents) applyPreviewServerEvent(threadRef, result.value, options);
      };

      get.addFinalizer(() => {
        disposed = true;
      });
      const initialEvent = get.once(eventsAtom);
      get.subscribe(sessionsAtom, (result) => {
        reconciled = true;
        reconcileSessions(result);
      });
      get.subscribe(eventsAtom, (result) => {
        eventsVersion += 1;
        // The server's PubSub does not replay. The retained value is historical
        // even if the atom re-emits it while reconnecting.
        applyLatestEvent(result, {
          replay:
            AsyncResult.isSuccess(initialEvent) &&
            AsyncResult.isSuccess(result) &&
            result.value === initialEvent.value,
        });
      });
      get.mount(sessionsAtom);
      get.mount(eventsAtom);
      queueMicrotask(() => {
        if (disposed) return;
        if (!reconciled) reconcileSessions(get.once(sessionsAtom));
        if (eventsVersion === 0) applyLatestEvent(initialEvent, { replay: true });
      });
    }).pipe(Atom.setIdleTTL(idleTtlMs), Atom.withLabel(`preview:session-sync:${threadKey}`));
  });
}

const previewSessionSyncAtom = createPreviewSessionSyncAtom(previewEnvironment);

export function usePreviewSession(threadRef: ScopedThreadRef): void {
  useAtomValue(previewSessionSyncAtom(scopedThreadKey(threadRef)));
}
