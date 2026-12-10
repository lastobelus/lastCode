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
  type LastCodeOpenDocketListedAsk,
  type LastCodeOpenDocketAction,
  type LastCodeOpenDocketActResult,
  type LastCodeOpenDocketAskId,
  type LastCodeOpenDocketListing,
  type LastCodeOpenDocketSummary,
  type MessageId,
  type ResponseContextRecord,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, HistoryIcon } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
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
import { Button } from "~/components/ui/button";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { openDocketCopy as copy } from "./OpenDocketCopy";
import { openDocketAtoms as atoms, openDocketReply } from "./OpenDocketReply";
import { undoRowVisible } from "./OpenDocketStrip.logic";

import { OpenDocketLinkedRequest } from "./OpenDocketLinkedRequest";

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
type Reply = (response: ResponseContextRecord) => boolean;

function CloseAskDetails({ onClose }: { onClose: () => void }) {
  const m = useMessages();
  return (
    <ComposerBanner.Dismiss
      type="button"
      className="ms-auto"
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
  onReply?: () => void;
  onClose: () => void;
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
      <div className="flex items-center gap-2 p-3">
        <p className="text-muted-foreground">
          {m(
            AsyncResult.isFailure(result)
              ? msg("Could not load the exchange.")
              : msg("Loading exchange…"),
          )}
        </p>
        <CloseAskDetails onClose={props.onClose} />
      </div>
    );
  }
  const origin = result.value;
  const askVersion = origin.askVersion ?? origin.changes.at(-1)?.version;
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
  return (
    <div className="space-y-3 p-3">
      <div className="flex flex-wrap items-baseline gap-x-2">
        {props.ask.state === "waiting" && origin.waitsOn ? (
          <>
            <span className="font-medium">{m(openDocketExchangeCopy.waitsOn)}</span>
            <span className="whitespace-pre-wrap break-words text-muted-foreground">
              {origin.waitsOn}
            </span>
          </>
        ) : (
          <span className="font-medium">{m(stateNames[props.ask.state])}</span>
        )}
      </div>
      <p className="whitespace-pre-wrap break-words">{origin.detail}</p>
      <div className="space-y-2 rounded-md border border-border px-3 py-2">
        <p className="font-medium">
          {m(
            props.ask.source === "detector"
              ? openDocketExchangeCopy.detected
              : openDocketExchangeCopy.opened,
          )}
        </p>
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
      <div className="sticky bottom-0 -mx-3 flex flex-wrap items-center gap-2 border-t border-border bg-background px-3 py-2">
        {props.canAct && open ? (
          <>
            {props.onReply ? (
              <Button
                type="button"
                size="compact"
                onMouseDown={preserveComposerFocus}
                disabled={props.busy || askVersion !== props.ask.version}
                onClick={props.onReply}
              >
                {m(copy.reply)}
              </Button>
            ) : null}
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
            onMouseDown={preserveComposerFocus}
            onClick={() => void goToMessage()}
          >
            {m(origin.response !== null ? copy.jumpToResponse : copy.jumpToTrigger)}
          </Button>
        ) : null}
        <CloseAskDetails onClose={props.onClose} />
      </div>
      {jumpError ? (
        <p role="status" className="text-muted-foreground">
          {m(msg("That message is unavailable in the transcript."))}
        </p>
      ) : null}
    </div>
  );
}

function AskRow(props: {
  ask: LastCodeOpenDocketSummary;
  selected: boolean;
  notificationFailed?: boolean;
  onSelect: () => void;
}) {
  const m = useMessages();
  return (
    <button
      type="button"
      data-open-ask-row=""
      aria-expanded={props.selected}
      className="group flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left hover:bg-accent focus-visible:outline focus-visible:outline-ring aria-expanded:bg-accent"
      onMouseDown={preserveComposerFocus}
      onClick={props.onSelect}
    >
      <ChevronRightIcon
        aria-hidden
        className="size-3 shrink-0 text-muted-foreground group-aria-expanded:rotate-90"
      />
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${dotClass[props.ask.state]}`} />
      <span className="sr-only">{m(stateNames[props.ask.state])}</span>
      <span className="min-w-0 grow truncate">{props.ask.title}</span>
      {props.ask.state === "draft" ? (
        <span aria-hidden className="shrink-0 text-muted-foreground">
          {m(stateNames.draft)}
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
  onClose: () => void;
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
      <p className="p-3 text-muted-foreground">
        {m(
          AsyncResult.isFailure(result)
            ? msg("Could not load ask history.")
            : msg("Loading history…"),
        )}
      </p>
    );
  }
  return (
    <div className="p-1.5">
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
              onClose={props.onClose}
              listRef={props.listRef}
            />
          ) : null}
        </div>
      ))}
    </div>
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
  replyToAsk,
}: {
  thread: ScopedThreadRef;
  listing: LastCodeOpenDocketListing;
  listRef: ListRef;
  replyToAsk: Reply;
}) {
  const m = useMessages();
  const canAct = useAtomValue(atoms.act.permissionAtom(thread.environmentId));
  const act = useAtomCommand(atoms.act, { reportFailure: false });
  const [selection, setSelection] = useState<LastCodeOpenDocketAskId | null>(null);
  const [history, setHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const asks = orderOpenAsks(listing.asks);
  const openAsk = history ? undefined : asks.find(({ id }) => id === selection);
  const panelOpen = openAsk !== undefined || history;
  const closePanel = () => {
    const panel = panelRef.current;
    if (panel?.contains(panel.ownerDocument.activeElement)) {
      panel.parentElement
        ?.querySelector<HTMLElement>(
          selection === null
            ? "[data-open-ask-history]"
            : "[data-open-ask-row][aria-expanded=true]",
        )
        ?.focus({ preventScroll: true });
    }
    if (selection === null) setHistory(false);
    else setSelection(null);
    setError(null);
  };
  const onPanelEscape = useEffectEvent((event: KeyboardEvent) => {
    const panel = panelRef.current;
    if (
      !panel ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229
    )
      return;
    const doc = panel.ownerDocument;
    const paneSelector = "[data-side-chat-pane]";
    const targetPane =
      doc.defaultView && event.target instanceof doc.defaultView.Element
        ? event.target.closest(paneSelector)
        : null;
    if (
      panel.closest(paneSelector) !== targetPane ||
      doc.querySelector(`:is(${TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR}):not([data-open-ask-panel])`)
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
    doc.addEventListener("keydown", onKeyDown, true);
    return () => doc.removeEventListener("keydown", onKeyDown, true);
  }, [panelOpen]);
  const visibleUndo =
    undo !== null && undoRowVisible(listing.revision, undo.before) ? undo.result : null;
  const count = asks.length;
  const ready = asks.filter(({ state }) => state === "ready").length;
  const waiting = asks.filter(({ state }) => state === "waiting").length;
  if (count === 0 && listing.closedCount === 0 && !visibleUndo && !history) return null;

  const chooseAsk = (id: LastCodeOpenDocketAskId) => {
    setSelection(selection === id ? null : id);
    setError(null);
  };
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
      setSelection(null);
      setUndo(action === "undo" ? null : { result: result.value, before: listing.revision });
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error ? failure.message : m(msg("Could not change the ask."));
      setError(message);
    }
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
          className="absolute inset-x-0 bottom-full z-10 mb-1.5 max-h-[40dvh] overflow-auto overscroll-contain rounded-lg border border-border bg-background shadow-md"
        >
          {history ? (
            <History
              thread={thread}
              historyRevision={listing.historyRevision}
              selection={selection}
              onSelect={chooseAsk}
              onClose={closePanel}
              canAct={canAct}
              busy={busy}
              onAct={onAct}
              listRef={listRef}
            />
          ) : openAsk ? (
            <AskDetails
              key={openAsk.id}
              thread={thread}
              ask={openAsk}
              historyRevision={listing.historyRevision}
              canAct={canAct}
              busy={busy}
              onAct={onAct}
              onClose={closePanel}
              onReply={() => {
                if (replyToAsk(openDocketReply(thread, openAsk))) setSelection(null);
              }}
              listRef={listRef}
            />
          ) : null}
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
            aria-expanded={history}
            onMouseDown={preserveComposerFocus}
            onClick={() => {
              setHistory(!history);
              setSelection(null);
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
              selected={openAsk?.id === ask.id}
              onSelect={() => {
                setHistory(false);
                chooseAsk(ask.id);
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
  replyToAsk: Reply;
};

function OpenDocketSubscription(props: OpenDocketThreadProps) {
  const { thread } = props;
  const listing = useAtomValue(
    atoms.open({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId },
    }),
  );
  return AsyncResult.isSuccess(listing) ? (
    <OpenDocketContent {...props} listing={listing.value} />
  ) : null;
}

function AuthorizedOpenDocket(props: OpenDocketThreadProps) {
  const canRead = useEnvironmentScope(props.thread.environmentId, AuthOrchestrationReadScope);
  return canRead ? <OpenDocketSubscription {...props} /> : null;
}

export function OpenDocketStrip({
  threadRef,
  listRef,
  replyToAsk,
}: {
  threadRef: ScopedThreadRef | null;
  listRef: ListRef;
  replyToAsk: Reply;
}) {
  return threadRef === null ? null : (
    <AuthorizedOpenDocket
      key={scopedThreadKey(threadRef)}
      thread={threadRef}
      listRef={listRef}
      replyToAsk={replyToAsk}
    />
  );
}
