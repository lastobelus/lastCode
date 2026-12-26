import { useAtomValue } from "@effect/atom-react";
import type { LegendListRef } from "@legendapp/list/react-native";
import { useIsFocused } from "@react-navigation/native";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { LastUserMessageDirection } from "@t3tools/client-runtime/state/last-user-message";
import { pendingThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LastUserMessageTarget } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type ThreadFeedEntry,
  threadFeedEntryMatchesSource,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails, lastUserMessageTargetAtom } from "../../state/threads";
import type { LastUserMessageJump } from "./lastUserMessageNavigation";
import type { ThreadFeedHistoryControls } from "./threadFeedProps";

type Target = OrchestrationV2LastUserMessageTarget;
const NO_TARGET = Atom.make<Target | null>(null);
const NO_ROWS = Atom.make<ReadonlyArray<ThreadStructureVisibleTurnItem>>([]);

export function useLastUserMessageJump(input: {
  readonly enabled: boolean;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadKey: string;
  readonly paletteMessageId: MessageId | null;
  readonly feed: ReadonlyArray<ThreadFeedEntry> | undefined;
  readonly history: ThreadFeedHistoryControls | undefined;
  readonly listRef: RefObject<LegendListRef | null>;
}) {
  const { threadKey, threadRef, listRef } = input;
  const focused = useIsFocused();
  const activeRef = input.enabled && focused ? threadRef : null;
  const atom = activeRef === null ? NO_TARGET : lastUserMessageTargetAtom(activeRef);
  const target = useAtomValue(atom);
  const [observed, setObserved] = useState<{
    readonly sourceItemId: string;
    readonly direction: LastUserMessageDirection | null;
  } | null>(null);
  const [jump, setJump] = useState<LastUserMessageJump | null>(null);
  const jumpRows = useAtomValue(
    jump !== null && activeRef !== null && input.feed === undefined
      ? environmentThreadDetails.quietVisibleTurnItemsAtom(activeRef)
      : NO_ROWS,
  );
  const owner = useRef<LastUserMessageJump | null>(null);
  const loadStarted = useRef<LastUserMessageJump | null>(null);
  const recordDirection = (sourceItemId: string, direction: LastUserMessageDirection | null) => {
    setObserved({ sourceItemId, direction });
  };
  const cancel = () => {
    if (owner.current === null) return;
    owner.current.finish(false);
    listRef.current?.cancelScroll();
  };
  const direction =
    input.paletteMessageId === null && target && observed?.sourceItemId === target.sourceItemId
      ? observed.direction
      : null;
  const start = () => {
    const list = listRef.current;
    if (
      !target ||
      !direction ||
      !activeRef ||
      !list ||
      pendingThreadMessageJump(threadKey) !== null
    )
      return;
    let resumeAtEnd = false;
    const request: LastUserMessageJump = {
      target,
      isCurrent: () =>
        owner.current === request &&
        pendingThreadMessageJump(threadKey) === null &&
        appAtomRegistry.get(atom)?.sourceItemId === target.sourceItemId,
      finish: (resumeFollow = true) => {
        if (owner.current !== request) return;
        resumeAtEnd = resumeFollow;
        owner.current = null;
        setJump(null);
      },
      mayResumeFollow: () => resumeAtEnd,
    };
    if (appAtomRegistry.get(atom)?.sourceItemId !== target.sourceItemId) return;
    owner.current = request;
    list.cancelScroll();
    setJump(request);
  };

  const invalidated =
    jump !== null &&
    (target?.sourceItemId !== jump.target.sourceItemId || input.paletteMessageId !== null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases native scrolling on target, visibility, or competing palette changes
  useLayoutEffect(() => {
    if (invalidated) cancel();
  }, [invalidated, cancel]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates outstanding history and positioning when leaving this feed
  useLayoutEffect(
    () => () => {
      owner.current = null;
    },
    [],
  );

  const loaded =
    jump !== null &&
    (input.feed?.some((entry) => threadFeedEntryMatchesSource(entry, jump.target.messageId)) ??
      jumpRows.some(
        (row) => row.visibility === "local" && row.sourceItemId === jump.target.sourceItemId,
      ));
  const loadUnseenTarget = useEffectEvent((request: LastUserMessageJump) => {
    if (!request.isCurrent() || loadStarted.current === request || activeRef === null) return;
    const load = input.history?.onLoadLastUserMessage;
    if (load === undefined) {
      request.finish();
      return;
    }
    loadStarted.current = request;
    void load(request.target).then(
      (ok) => {
        if (!request.isCurrent()) return;
        const rows = appAtomRegistry.get(environmentThreadDetails.visibleTurnItemsAtom(activeRef));
        if (
          !ok ||
          !rows.some(
            (row) => row.visibility === "local" && row.sourceItemId === request.target.sourceItemId,
          )
        ) {
          request.finish();
        }
      },
      () => request.finish(),
    );
  });
  const loading = input.history?.loading === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads history only after committing the list's paused follow state
  useEffect(() => {
    if (jump !== null && !invalidated && !loaded && !loading) loadUnseenTarget(jump);
  }, [invalidated, jump, loaded, loading]);

  return { target, direction, recordDirection, jump, start, cancel };
}
