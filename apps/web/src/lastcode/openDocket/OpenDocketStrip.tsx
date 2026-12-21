import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { LegendListRef } from "@legendapp/list/react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  linkedRequestDecision,
  linkedRequestStatus,
  openDocketExchangeCopy,
  openDocketTriggerSender,
  orderOpenAsks,
} from "@t3tools/client-runtime/state/lastcode-open-docket";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type LastCodeOpenDocketListedAsk,
  type LastCodeOpenDocketAction,
  type LastCodeOpenDocketActResult,
  type LastCodeOpenDocketAskId,
  type LastCodeOpenDocketListing,
  type LastCodeOpenDocketSummary,
  type MessageId,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, HistoryIcon } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import ChatMarkdown from "~/components/ChatMarkdown";
import { RelativeTime } from "~/components/RelativeTime";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "~/components/chat/composerFocusRedirect";
import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import {
  countPreparingComposerImages,
  usePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { pendingDraftWork } from "~/components/chat/pendingDraftWork";
import { Button } from "~/components/ui/button";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import type { ChatMessage } from "~/types";
import { openDocketCopy as copy } from "./OpenDocketCopy";
import {
  draftOpenAsk,
  followOpenAsk,
  isOpenAskEscapeTarget,
  openDocketReply,
  openDocketPanelAskId,
  pendingAskReplyKeys,
  undoRowVisible,
} from "./OpenDocketStrip.logic";
import { OpenDocketLinkedRequest } from "./OpenDocketLinkedRequest";
import { submitOpenDocketQuickReply, type QuickReplyAnswer } from "./OpenDocketQuickReply";
import { subscribeDraftWorkCompletion } from "./draftWorkCompletion";
import { openDocketAtoms as atoms, useOpenDocketListing } from "./openDocketAtoms";
import {
  askViewNeedsReply,
  clearSidebarAskIntent,
  registerSidebarAskView,
  useSidebarAskIntent,
} from "./sidebar/sidebarAskIntent";

const stateNames = {
  draft: msg("First detected"),
  ready: copy.ready,
  waiting: copy.waiting,
  done: msg("Done"),
  dismissed: msg("Dismissed"),
  resolved: msg("Resolved"),
  dropped: msg("Dropped"),
};
const changeNames = {
  opened: msg("Opened"),
  updated: msg("Updated"),
  ready: stateNames.ready,
  waiting: stateNames.waiting,
  resolved: stateNames.resolved,
  done: stateNames.done,
  dismissed: stateNames.dismissed,
  undone: msg("Reopened"),
  dropped: stateNames.dropped,
  "request-answered": msg("Linked request answered"),
};
const dotClass = {
  ready: "bg-success",
  waiting: "bg-warning",
  draft: "border border-muted-foreground",
  done: "bg-muted-foreground",
  dismissed: "bg-muted-foreground",
  resolved: "bg-muted-foreground",
  dropped: "bg-muted-foreground",
};

function preserveComposerFocus(event: MouseEvent) {
  if (event.button === 0) event.preventDefault();
}

type ListRef = RefObject<LegendListRef | null>;

function messageRow(list: LegendListRef, id: MessageId) {
  const rows = list.getState().data as ReadonlyArray<MessagesTimelineRow>;
  return rows.findIndex((row) =>
    row.kind === "message" ? row.message.id === id : row.kind === "sent-message" && row.id === id,
  );
}

type Act = (ask: LastCodeOpenDocketSummary, action: LastCodeOpenDocketAction) => Promise<void>;

function CloseAskDetails({ onClose }: { onClose: () => void }) {
  const m = useMessages();
  return (
    <ComposerBanner.Dismiss
      type="button"
      className="absolute end-1.5 top-1.5 z-10"
      aria-label={m(msg("Close"))}
      onMouseDown={preserveComposerFocus}
      onClick={onClose}
    />
  );
}

function AskDetails(props: {
  thread: ScopedThreadRef;
  ask: LastCodeOpenDocketListedAsk;
  historyRevision: string;
  canAct: boolean;
  busy: boolean;
  onAct: Act;
  onReply?: (() => void) | undefined;
  replyDisabled?: boolean;
  onQuickReply?: (answer: QuickReplyAnswer) => void;
  listRef: ListRef;
}) {
  const m = useMessages();
  const loadEarlier = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    reportFailure: false,
  });
  const [jumpError, setJumpError] = useState(false);
  const registry = useContext(RegistryContext);
  const jump = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the history registry subscription if the exchange closes during a jump.
  useEffect(() => () => jump.current?.abort(), []);
  const result = useAtomValue(
    atoms.origin({
      environmentId: props.thread.environmentId,
      input: { askId: props.ask.id, historyRevision: props.historyRevision },
    }),
  );
  if (!AsyncResult.isSuccess(result)) {
    return (
      <p className="p-3 pe-10 text-muted-foreground">
        {m(
          AsyncResult.isFailure(result)
            ? msg("Could not load the exchange.")
            : msg("Loading exchange…"),
        )}
      </p>
    );
  }
  const origin = result.value;
  const trigger = origin.trigger?.canJumpToMessage ? origin.trigger : null;
  const target = origin.response ?? trigger;
  const goToMessage = async () => {
    const list = props.listRef.current;
    if (target === null || list === null) return;
    jump.current?.abort();
    const controller = new AbortController();
    jump.current = controller;
    setJumpError(false);
    const history = environmentThreadDetails.historyAtom(props.thread);
    const waitUntilIdle = () =>
      new Promise<void>((resolve) => {
        const finish = () => {
          unsubscribe();
          controller.signal.removeEventListener("abort", finish);
          resolve();
        };
        const unsubscribe = registry.subscribe(history, (value) => {
          if (!value.loading) finish();
        });
        controller.signal.addEventListener("abort", finish, { once: true });
        if (!registry.get(history).loading || controller.signal.aborted) finish();
      });
    const current = () => !controller.signal.aborted && props.listRef.current === list;
    const tryScroll = async (id: MessageId) => {
      const index = messageRow(list, id);
      if (index < 0) return false;
      list.cancelScroll();
      await list.scrollToIndex({ index, viewPosition: 0.2, animated: false });
      return true;
    };
    if (await tryScroll(target.id)) return;
    while (current()) {
      await waitUntilIdle();
      if (!current()) return;
      const result = await loadEarlier({
        environmentId: props.thread.environmentId,
        input: {
          threadId: props.thread.threadId,
          throughEntryId: target.id,
          runId: origin.runId,
          detach: true,
        },
      });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!current()) return;
      if (await tryScroll(target.id)) return;
      if (result._tag !== "Success" || result.value._tag !== "busy") break;
    }
    if (current()) setJumpError(true);
  };

  const closedByOwner = props.ask.state === "done" || props.ask.state === "dismissed";
  const open =
    props.ask.state === "draft" || props.ask.state === "waiting" || props.ask.state === "ready";
  const onQuickReply = props.onQuickReply;
  return (
    <div className="space-y-3 px-3 pt-3 [&>*:first-child]:pe-8">
      {props.ask.state === "waiting" ? (
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">
            {m(origin.waitsOn ? openDocketExchangeCopy.waitsOn : stateNames.waiting)}
          </span>
          {origin.waitsOn ? (
            <span className="whitespace-pre-wrap break-words text-muted-foreground">
              {origin.waitsOn}
            </span>
          ) : null}
        </div>
      ) : null}
      <p className="pb-4 whitespace-pre-wrap break-words">{origin.detail}</p>
      <div className="space-y-2 border-s-2 border-border ps-2.5">
        <div>
          <p className="flex flex-wrap items-baseline gap-x-2 font-medium">
            {m(openDocketExchangeCopy.turnStartedBy)}
            {origin.trigger === null ? null : (
              <span className="font-normal text-muted-foreground">
                {m(openDocketTriggerSender(origin.trigger))}
                {origin.trigger.senderTitle === null ? "" : ` · ${origin.trigger.senderTitle}`}
              </span>
            )}
          </p>
          <p className="whitespace-pre-wrap break-words text-muted-foreground">
            {origin.trigger?.text ?? m(msg("The triggering message is unavailable."))}
          </p>
          {origin.trigger?.attachments.length ? (
            <ul className="break-words text-muted-foreground">
              {origin.trigger.attachments.map(({ id, name }) => (
                <li key={id}>{name}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <div>
          <p className="font-medium">{m(msg("Agent response"))}</p>
          {origin.response === null ? (
            <p className="text-muted-foreground">
              {m(
                origin.missingResponse
                  ? msg("The agent response is unavailable.")
                  : msg("The agent is still working on this response."),
              )}
            </p>
          ) : (
            <ChatMarkdown
              text={origin.response.text}
              cwd={undefined}
              threadRef={props.thread}
              parseRawHtml={false}
              renderInsights={false}
              taskListDisabled
              headingLevelOffset={3}
              className="mt-1 text-xs text-muted-foreground"
            />
          )}
        </div>
      </div>
      {origin.unblocks === null ? null : (
        <div>
          <p className="font-medium">{m(msg("What it unblocks"))}</p>
          <p className="whitespace-pre-wrap break-words text-muted-foreground">{origin.unblocks}</p>
        </div>
      )}
      {origin.changes.length < 2 ? null : (
        <div>
          <p className="font-medium">{m(msg("What changed"))}</p>
          <ul className="space-y-1 text-muted-foreground">
            {origin.changes.slice(1).map((change) => (
              <li className="flex flex-wrap gap-x-2" key={change.version}>
                <span>{m(changeNames[change.kind])}</span>
                <RelativeTime timestamp={change.createdAt} />
                {change.notification === "not-delivered" ? (
                  <span className="text-warning-foreground">{m(msg("Agent not notified"))}</span>
                ) : null}
                {change.requestAnswers?.map(({ id, decision }) => (
                  <span key={id} className="break-all">
                    <code>{id}</code>
                    {" · "}
                    {m(
                      decision === null
                        ? linkedRequestStatus.answered
                        : linkedRequestDecision[decision],
                    )}
                  </span>
                ))}
                {change.note === null ? null : <span className="break-words">{change.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="sticky bottom-0 -mx-3 flex flex-wrap items-center gap-2 border-t border-border bg-popover px-3 py-2">
        {props.canAct && open ? (
          <>
            {props.onReply ? (
              <Button
                type="button"
                size="compact"
                onMouseDown={preserveComposerFocus}
                disabled={props.replyDisabled}
                onClick={props.onReply}
              >
                {m(copy.reply)}
              </Button>
            ) : null}
            {onQuickReply && origin.askVersion !== undefined
              ? (["Yes", "No"] as const).map((answer) => (
                  <Button
                    key={answer}
                    type="button"
                    variant="outline"
                    size="compact"
                    onMouseDown={preserveComposerFocus}
                    disabled={
                      props.busy || props.replyDisabled || origin.askVersion !== props.ask.version
                    }
                    onClick={() => onQuickReply(answer)}
                  >
                    {m(answer === "Yes" ? copy.yes : copy.no)}
                  </Button>
                ))
              : null}
            {props.ask.requestLink === undefined ? (
              <Button
                type="button"
                variant="outline"
                size="compact"
                onMouseDown={preserveComposerFocus}
                disabled={props.busy}
                onClick={() => void props.onAct(props.ask, "done")}
              >
                {m(copy.handled)}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="compact"
              onMouseDown={preserveComposerFocus}
              disabled={props.busy}
              onClick={() => void props.onAct(props.ask, "dismiss")}
            >
              {m(copy.dismiss)}
            </Button>
          </>
        ) : null}
        {props.canAct && closedByOwner ? (
          <Button
            type="button"
            size="compact"
            variant="outline"
            onMouseDown={preserveComposerFocus}
            disabled={props.busy}
            onClick={() => void props.onAct(props.ask, "undo")}
          >
            {m(msg("Undo"))}
          </Button>
        ) : null}
        {target !== null ? (
          <Button
            type="button"
            size="compact"
            variant="ghost"
            className="ms-auto"
            onMouseDown={preserveComposerFocus}
            onClick={() => void goToMessage()}
          >
            {m(origin.response !== null ? copy.jumpToResponse : copy.jumpToTrigger)}
          </Button>
        ) : null}
        {jumpError ? (
          <p role="status" className="basis-full text-muted-foreground">
            {m(msg("That message is unavailable in the transcript."))}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function AskRow(props: {
  ask: LastCodeOpenDocketSummary;
  selected: boolean;
  pending?: boolean;
  disabled?: boolean;
  notificationFailed?: boolean;
  onSelect: () => void;
}) {
  const m = useMessages();
  return (
    <button
      type="button"
      data-open-ask-row=""
      aria-expanded={props.selected}
      disabled={props.disabled}
      className={cn(
        "flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left enabled:hover:bg-accent focus-visible:outline focus-visible:outline-ring disabled:opacity-60",
        props.selected && "bg-accent text-foreground",
      )}
      onMouseDown={preserveComposerFocus}
      onClick={props.onSelect}
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 text-sidebar-muted-foreground",
          props.selected && "rotate-90",
        )}
      />
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${dotClass[props.ask.state]}`} />
      <span className="sr-only">{m(stateNames[props.ask.state])}</span>
      <span className="flex min-w-0 grow items-center gap-2">
        <span className={cn("min-w-0 truncate", props.pending && "italic")}>{props.ask.title}</span>
        {props.pending ? (
          <span className="shrink-0 rounded-full bg-accent px-1.5 text-3xs/[15px] font-bold text-white">
            {m(msg({ context: "open ask awaiting the agent after a reply" })`pending`)}
          </span>
        ) : null}
      </span>
      {props.ask.state === "draft" || (props.selected && props.ask.state === "ready") ? (
        <span aria-hidden className="shrink-0 text-muted-foreground">
          {m(stateNames[props.ask.state])}
        </span>
      ) : null}
      {props.notificationFailed ? (
        <span className="shrink-0 text-warning-foreground">{m(msg("Agent not notified"))}</span>
      ) : null}
      <span className="shrink-0 text-muted-foreground">
        <RelativeTime timestamp={props.ask.createdAt} />
      </span>
    </button>
  );
}

function History(props: {
  thread: ScopedThreadRef;
  historyRevision: string;
  selection: LastCodeOpenDocketAskId | null;
  onSelect: (id: LastCodeOpenDocketAskId) => void;
  canAct: boolean;
  busy: boolean;
  onAct: Act;
  listRef: ListRef;
}) {
  const m = useMessages();
  const result = useAtomValue(
    atoms.history({
      environmentId: props.thread.environmentId,
      input: { threadId: props.thread.threadId },
    }),
  );
  if (!AsyncResult.isSuccess(result)) {
    return (
      <p className="p-3 pe-10 text-muted-foreground">
        {m(
          AsyncResult.isFailure(result)
            ? msg("Could not load ask history.")
            : msg("Loading history…"),
        )}
      </p>
    );
  }
  return (
    <div className="p-1.5 pt-8">
      {result.value.length === 0 ? (
        <p className="px-2 py-1 text-muted-foreground">{m(msg("No closed asks."))}</p>
      ) : null}
      {result.value.map((ask) => (
        <div key={ask.id}>
          <AskRow
            ask={ask}
            notificationFailed={ask.notificationFailed}
            selected={ask.id === props.selection}
            onSelect={() => props.onSelect(ask.id)}
          />
          {ask.id === props.selection ? (
            <AskDetails
              thread={props.thread}
              ask={ask}
              historyRevision={props.historyRevision}
              canAct={props.canAct}
              busy={props.busy}
              onAct={props.onAct}
              listRef={props.listRef}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function ClosedAskDetails({
  askId,
  ...props
}: Omit<Parameters<typeof AskDetails>[0], "ask" | "canAct" | "onReply"> & {
  askId: LastCodeOpenDocketAskId;
}) {
  const m = useMessages();
  const result = useAtomValue(
    atoms.history({
      environmentId: props.thread.environmentId,
      input: { threadId: props.thread.threadId },
    }),
  );
  const ask = AsyncResult.isSuccess(result)
    ? result.value.find(({ id }) => id === askId)
    : undefined;
  return (
    <>
      <p className="px-3 pt-3 pe-10 font-medium">{m(copy.closed)}</p>
      {ask ? (
        <AskDetails {...props} ask={ask} canAct={false} />
      ) : (
        <p className="px-3 pb-3 pt-1 text-muted-foreground">
          {m(
            AsyncResult.isInitial(result)
              ? msg("Loading history…")
              : msg("Could not load the exchange."),
          )}
        </p>
      )}
    </>
  );
}

type Undo = {
  result: LastCodeOpenDocketActResult;
  before: number;
};

function OpenDocketContent({
  thread,
  listing,
  listRef,
  composerScope,
  draftTarget,
  editingQueuedRun,
  answeringProviderQuestion,
  focusComposer,
  threadFindActive,
  optimisticMessages,
  projectedMessages,
  projectedRuns,
}: OpenDocketThreadProps & { listing: LastCodeOpenDocketListing }) {
  const m = useMessages();
  const canAct = useAtomValue(atoms.act.permissionAtom(thread.environmentId));
  const canSend = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const act = useAtomCommand(atoms.act, { reportFailure: false });
  const [historySelection, setHistorySelection] = useState<LastCodeOpenDocketAskId | null>(null);
  const [viewOnlySelection, setViewOnlySelection] = useState<LastCodeOpenDocketAskId | null>(null);
  const [history, setHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const draftReply = useComposerDraftStore((store) => store.getComposerDraft(draftTarget)?.replyTo);
  const hasDraftContent = useComposerDraftStore((store) =>
    composerDraftHasUserContent(store.getComposerDraft(draftTarget)),
  );
  const targetKey = composerTargetKey(draftTarget);
  const hasPreparingImages = usePreparingComposerImages(targetKey).length > 0;
  const supportsReplies = listing.supportsAskReplies === true;
  const selected = editingQueuedRun ? null : draftOpenAsk(thread, draftReply);
  const selectedId = editingQueuedRun
    ? null
    : openDocketPanelAskId(history, viewOnlySelection, selected);
  const asks = orderOpenAsks(listing.asks);
  const pendingReplies =
    asks.length === 0
      ? null
      : pendingAskReplyKeys(thread, optimisticMessages, projectedMessages, projectedRuns);
  const liveAsk = listing.asks.find(({ id }) => id === selectedId);
  const showingHistory = history;
  const panelOpen = selectedId !== null || showingHistory;
  const viewedAskId = supportsReplies && selectedId === viewOnlySelection ? selectedId : null;
  const viewedAskVersion = liveAsk?.version ?? null;
  const needsReplySelection =
    viewedAskId !== null &&
    askViewNeedsReply({ askId: viewedAskId, askVersion: viewedAskVersion }, selected);
  const threadKey = scopedThreadKey(thread);
  const sidebarIntent = useSidebarAskIntent((state) =>
    state.intent?.threadKey === threadKey ? state.intent : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A one-shot sidebar navigation opens details without selecting a composer reply.
  useEffect(() => {
    if (!sidebarIntent || editingQueuedRun || !clearSidebarAskIntent(sidebarIntent)) return;
    queueMicrotask(() => {
      setHistory(false);
      setHistorySelection(null);
      setError(null);
      setViewOnlySelection(sidebarIntent.askId);
    });
  }, [editingQueuedRun, sidebarIntent]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The send handler reads the ask shown by this committed panel.
  useLayoutEffect(() => {
    if (viewedAskId !== null)
      return registerSidebarAskView(composerScope, threadKey, {
        askId: viewedAskId,
        askVersion: viewedAskVersion,
      });
  }, [composerScope, threadKey, viewedAskId, viewedAskVersion]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- An empty draft follows the existing persisted selection as its ask changes.
  useEffect(() => {
    if (!selected) return;
    const replyAsk = listing.asks.find(({ id }) => id === selected.ask.askId);
    const next = followOpenAsk(thread, selected, replyAsk, hasDraftContent || hasPreparingImages);
    if (selected === next) return;
    const followIfEmpty = () => {
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(draftTarget);
      if (
        draft?.replyTo === selected &&
        !composerDraftHasUserContent(draft) &&
        countPreparingComposerImages(targetKey) === 0 &&
        !pendingDraftWork.has(targetKey)
      )
        store.setReplyTo(draftTarget, next);
    };
    if (pendingDraftWork.has(targetKey))
      return subscribeDraftWorkCompletion(targetKey, followIfEmpty);
    followIfEmpty();
  }, [draftTarget, hasDraftContent, hasPreparingImages, listing, selected, targetKey, thread]);
  const clearSelection = (askId: LastCodeOpenDocketAskId) => {
    if (viewOnlySelection === askId) {
      setViewOnlySelection(null);
      return;
    }
    const store = useComposerDraftStore.getState();
    const reply = draftOpenAsk(thread, store.getComposerDraft(draftTarget)?.replyTo);
    if (reply?.ask.askId === askId) store.setReplyTo(draftTarget, null);
  };
  const closePanel = () => {
    const panel = panelRef.current;
    if (panel?.contains(panel.ownerDocument.activeElement)) {
      panel.parentElement
        ?.querySelector<HTMLElement>(
          showingHistory ? "[data-open-ask-history]" : "[data-open-ask-row][aria-expanded=true]",
        )
        ?.focus({ preventScroll: true });
    }
    setHistory(false);
    setHistorySelection(null);
    if (selectedId !== null) clearSelection(selectedId);
    setError(null);
  };
  const onPanelEscape = useEffectEvent((event: KeyboardEvent) => {
    const panel = panelRef.current;
    if (
      !panel ||
      threadFindActive ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229
    )
      return;
    if (
      !isOpenAskEscapeTarget(panel, event.target) ||
      panel.ownerDocument.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    closePanel();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape also closes the panel when the editor still has focus.
  useEffect(() => {
    const doc = panelRef.current?.ownerDocument;
    if (!panelOpen || !doc) return;
    const onKeyDown = (event: KeyboardEvent) => onPanelEscape(event);
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener("keydown", onKeyDown);
  }, [panelOpen]);
  const visibleUndo =
    undo !== null && undoRowVisible(listing.revision, undo.before) ? undo.result : null;
  const count = asks.length;
  const ready = asks.filter(({ state }) => state === "ready").length;
  const waiting = asks.filter(({ state }) => state === "waiting").length;
  if (count === 0 && listing.closedCount === 0 && !visibleUndo && !panelOpen) return null;
  const onAct: Act = async (ask, action) => {
    if (!canAct || busy) return;
    setBusy(true);
    setError(null);
    const result = await act({
      environmentId: thread.environmentId,
      input: { askId: ask.id, action, expectedVersion: ask.version },
    });
    setBusy(false);
    if (result._tag === "Success") {
      if (action !== "undo") clearSelection(ask.id);
      setHistorySelection(null);
      setUndo(action === "undo" ? null : { result: result.value, before: listing.revision });
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error ? failure.message : m(msg("Could not change the ask."));
      setError(message);
    }
  };
  const onQuickReply = async (ask: LastCodeOpenDocketListedAsk, answer: QuickReplyAnswer) => {
    if (!selected || busy || answeringProviderQuestion) return;
    const sending = submitOpenDocketQuickReply(
      thread,
      {
        answer,
        selection: selected,
        displayedReply: openDocketReply(thread, ask),
      },
      m,
    );
    if (typeof sending === "string") {
      setError(sending);
      return;
    }
    setError(null);
    setBusy(true);
    await sending.catch(() => setError(m(msg("Message not sent"))));
    setBusy(false);
  };
  return (
    <section
      aria-label={m(msg("Open asks"))}
      className="relative mb-1.5 rounded-lg border border-border bg-background text-xs"
    >
      {panelOpen ? (
        <div
          ref={panelRef}
          data-open-ask-panel=""
          className="surface-glass absolute inset-x-0 bottom-full z-10 mb-1.5 flex max-h-[40dvh] flex-col overflow-hidden rounded-lg border border-border shadow-sm"
        >
          <CloseAskDetails onClose={closePanel} />
          <div className="min-h-0 overflow-auto overscroll-contain">
            {needsReplySelection && liveAsk && canAct && canSend && !answeringProviderQuestion ? (
              <p className="px-3 pt-3 pe-10 text-muted-foreground">
                {m(copy.confirmViewedAskReply)}
              </p>
            ) : null}
            {showingHistory ? (
              <History
                thread={thread}
                historyRevision={listing.historyRevision}
                selection={historySelection}
                onSelect={(id) => {
                  setHistorySelection((current) => (current === id ? null : id));
                  setError(null);
                }}
                canAct={canAct}
                busy={busy}
                onAct={onAct}
                listRef={listRef}
              />
            ) : liveAsk ? (
              <AskDetails
                key={liveAsk.id}
                thread={thread}
                ask={liveAsk}
                historyRevision={listing.historyRevision}
                canAct={canAct}
                busy={busy}
                onAct={onAct}
                replyDisabled={answeringProviderQuestion}
                {...(supportsReplies &&
                canSend &&
                selected?.ask.askId === liveAsk.id &&
                liveAsk.requestLink === undefined
                  ? {
                      onQuickReply: (answer: QuickReplyAnswer) =>
                        void onQuickReply(liveAsk, answer),
                    }
                  : {})}
                onReply={
                  supportsReplies
                    ? () => {
                        if (viewOnlySelection === liveAsk.id) {
                          useComposerDraftStore
                            .getState()
                            .setReplyTo(draftTarget, openDocketReply(thread, liveAsk));
                          setViewOnlySelection(null);
                        }
                        const panel = panelRef.current;
                        const focused = panel?.ownerDocument.activeElement;
                        if (
                          focused?.matches("[data-lastcode-source-composer]") &&
                          focused.closest("[data-chat-column]") ===
                            panel?.closest("[data-chat-column]")
                        )
                          return;
                        focusComposer();
                      }
                    : undefined
                }
                listRef={listRef}
              />
            ) : viewOnlySelection ? (
              <p role="status" className="px-3 py-2 text-muted-foreground">
                {m(msg("This ask was closed."))}
              </p>
            ) : selected ? (
              <ClosedAskDetails
                key={selected.ask.askId}
                thread={thread}
                askId={selected.ask.askId}
                historyRevision={listing.historyRevision}
                busy={busy}
                onAct={onAct}
                listRef={listRef}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="flex min-h-7 items-center justify-between gap-2 px-2">
        <span className="font-medium">
          {m(
            msg`${plural({ count }, { one: part`${{ count }} open ask`, other: part`${{ count }} open asks` })} · ${{ ready }} ready · ${{ waiting }} waiting`,
          )}
        </span>
        {listing.closedCount > 0 || history ? (
          <Button
            size="micro"
            variant="ghost-muted"
            type="button"
            data-open-ask-history=""
            aria-expanded={showingHistory}
            onMouseDown={preserveComposerFocus}
            onClick={() => {
              setHistory(!showingHistory);
              setHistorySelection(null);
              setError(null);
            }}
          >
            <HistoryIcon aria-hidden />
            {m(msg({ context: "closed asks history" })`History`)}
            <ChevronDownIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      <div className="max-h-[24dvh] overflow-auto overscroll-contain px-1 pb-1">
        {asks.map((ask) => (
          <div key={ask.id}>
            <AskRow
              ask={ask}
              notificationFailed={ask.notificationFailed}
              selected={selectedId === ask.id}
              pending={
                ask.replyPending === true ||
                pendingReplies?.has(`${ask.id}:${ask.version}`) === true
              }
              disabled={editingQueuedRun}
              onSelect={() => {
                setHistory(false);
                setHistorySelection(null);
                setError(null);
                if (!supportsReplies) {
                  setViewOnlySelection((current) => (current === ask.id ? null : ask.id));
                  if (selected) clearSelection(selected.ask.askId);
                  return;
                }
                setViewOnlySelection(null);
                const store = useComposerDraftStore.getState();
                const current = draftOpenAsk(thread, store.getComposerDraft(draftTarget)?.replyTo);
                store.setReplyTo(
                  draftTarget,
                  current?.ask.askId === ask.id ? null : openDocketReply(thread, ask),
                );
              }}
            />
            {ask.requestLink === undefined ? null : (
              <OpenDocketLinkedRequest
                source={thread}
                link={ask.requestLink}
                reason={ask.linkReason}
              />
            )}
          </div>
        ))}
      </div>
      {visibleUndo ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-t border-border px-2 py-1 text-muted-foreground"
        >
          <span>{m(visibleUndo.ask.state === "done" ? msg("Marked done") : msg("Dismissed"))}</span>
          {canAct ? (
            <Button
              size="micro"
              variant="ghost-muted"
              type="button"
              disabled={busy}
              onMouseDown={preserveComposerFocus}
              onClick={() => void onAct(visibleUndo.ask, "undo")}
            >
              {m(msg("Undo"))}
            </Button>
          ) : null}
        </div>
      ) : null}
      {listing.hasUndeliveredNotice ? (
        <p role="status" className="px-2 py-1 text-warning-foreground">
          {m(msg("The agent was not notified and will see this on its next turn."))}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-2 py-1 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

type OpenDocketThreadProps = {
  thread: ScopedThreadRef;
  listRef: ListRef;
  composerScope: object;
  draftTarget: ComposerThreadTarget;
  editingQueuedRun: boolean;
  answeringProviderQuestion: boolean;
  focusComposer: () => void;
  threadFindActive: boolean;
  optimisticMessages: ReadonlyArray<ChatMessage>;
  projectedMessages: OrchestrationV2ThreadProjection["messages"] | undefined;
  projectedRuns: OrchestrationV2ThreadProjection["runs"] | undefined;
};

function OpenDocketSubscription(props: OpenDocketThreadProps) {
  const listing = useOpenDocketListing(props.thread);
  return listing === null ? null : <OpenDocketContent {...props} listing={listing} />;
}

export function OpenDocketStrip({
  threadRef,
  ...props
}: Omit<OpenDocketThreadProps, "thread"> & { threadRef: ScopedThreadRef | null }) {
  return threadRef === null ? null : (
    <OpenDocketSubscription key={scopedThreadKey(threadRef)} thread={threadRef} {...props} />
  );
}
