import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import {
  isAskReadyForOwner,
  orderOpenAsks,
} from "@t3tools/client-runtime/state/lastcode-open-docket";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  LastCodeOpenDocketListedAsk,
  LastCodeOpenDocketListing,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId } from "react";
import { useLastCodeNavigateToThread } from "~/components/sidebar/useLastCodeThreadNavigation";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { OpenDocketLinkedRequest } from "../OpenDocketLinkedRequest";
import { openDocketCopy } from "../OpenDocketCopy";
import { openDocketAtoms, useOpenDocketListing } from "../openDocketAtoms";
import { useSidebarAskReply } from "./sidebarAskReply";
import { clearSidebarAskIntent, offerSidebarAskIntent } from "./sidebarAskIntent";

const noOrigin = Atom.make(null);
const pendingLabel = msg({ context: "open ask awaiting the agent after a reply" })`Reply submitted`;

function rowOrder(ask: LastCodeOpenDocketListedAsk) {
  if (isAskReadyForOwner(ask)) return 0;
  if (ask.replyPending) return 1;
  return ask.state === "waiting" ? 2 : 3;
}

function AskReason({
  thread,
  ask,
}: {
  readonly thread: ScopedThreadRef;
  readonly ask: LastCodeOpenDocketListedAsk;
}) {
  const result = useAtomValue(
    ask.requestLink === undefined || ask.state === "waiting"
      ? openDocketAtoms.sidebarOrigin({
          environmentId: thread.environmentId,
          input: { askId: ask.id, version: ask.version },
        })
      : noOrigin,
  );
  const origin =
    result !== null &&
    AsyncResult.isSuccess(result) &&
    (result.value.askVersion === undefined || result.value.askVersion === ask.version)
      ? result.value
      : null;
  const reason =
    (ask.state === "waiting" ? origin?.waitsOn : null) ??
    ask.linkReason?.unblocks ??
    origin?.unblocks ??
    ask.linkReason?.detail ??
    origin?.detail;
  return reason ? <> · {reason}</> : null;
}

function SidebarAskRow({
  thread,
  ask,
  canReply,
  navigate,
}: {
  readonly thread: ScopedThreadRef;
  readonly ask: LastCodeOpenDocketListedAsk;
  readonly canReply: boolean;
  readonly navigate: (thread: ScopedThreadRef) => Promise<void>;
}) {
  const m = useMessages();
  const titleId = useId();
  const { sending, pending: awaitingListing, reply } = useSidebarAskReply(thread, ask);
  const pending = ask.replyPending || awaitingListing;
  const ready = isAskReadyForOwner(ask) && !pending;
  const label = pending
    ? pendingLabel
    : sending
      ? msg("Sending reply…")
      : ask.state === "waiting"
        ? openDocketCopy.waiting
        : ask.state === "draft"
          ? msg("First detected")
          : openDocketCopy.ready;
  const minute = useNowMinute();
  const age = formatRelativeTimeLabel(ask.createdAt, m, Date.parse(`${minute}:59.999Z`));
  const open = async () => {
    const intent = offerSidebarAskIntent(thread, ask.id);
    try {
      await navigate(thread);
    } catch {
      clearSidebarAskIntent(intent);
      toastManager.add(
        stackedThreadToast({ type: "error", title: m(msg("Couldn’t open this ask’s thread.")) }),
      );
    }
  };
  return (
    <li className="min-w-0 border-t border-border/60 py-1.5 first:border-none">
      <div className="flex min-w-0 gap-1.5">
        <span
          aria-hidden
          className={cn(
            "mt-1.5 size-1.5 shrink-0 rounded-full",
            ready ? "bg-primary" : "bg-muted-foreground/50",
          )}
        />
        <div className="min-w-0 flex-1">
          <p
            id={titleId}
            className={cn(
              "break-words font-medium",
              ready ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {ask.title}
          </p>
          <p className="line-clamp-2 break-words text-muted-foreground">
            <span role="status">{m(label)}</span>
            {age ? ` · ${age}` : ""}
            <AskReason thread={thread} ask={ask} />
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="micro"
              aria-describedby={titleId}
              onClick={() => void open()}
            >
              {m(msg({ context: "verb, opens an ask’s details" })`Open`)}
            </Button>
            {canReply && ask.requestLink === undefined ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="micro"
                  aria-describedby={titleId}
                  disabled={!!pending || sending}
                  onClick={() => void reply("Yes")}
                >
                  {m(openDocketCopy.yes)}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="micro"
                  aria-describedby={titleId}
                  disabled={!!pending || sending}
                  onClick={() => void reply("No")}
                >
                  {m(openDocketCopy.no)}
                </Button>
              </>
            ) : null}
          </div>
          {ask.requestLink ? (
            <OpenDocketLinkedRequest
              source={thread}
              link={ask.requestLink}
              reason={undefined}
              compact
            />
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function SidebarOpenAsks({
  thread,
  hasPendingUserInput,
}: {
  readonly thread: ScopedThreadRef;
  readonly hasPendingUserInput: boolean;
}) {
  const listing = useOpenDocketListing(thread);
  return listing && listing.asks.length > 0 ? (
    <OpenAsksRows thread={thread} hasPendingUserInput={hasPendingUserInput} listing={listing} />
  ) : null;
}

function OpenAsksRows({
  thread,
  hasPendingUserInput,
  listing,
}: {
  readonly thread: ScopedThreadRef;
  readonly hasPendingUserInput: boolean;
  readonly listing: LastCodeOpenDocketListing;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const router = useRouter();
  const navigate = useLastCodeNavigateToThread(router);
  const asks = orderOpenAsks(listing.asks).sort((a, b) => rowOrder(a) - rowOrder(b));
  const ready = asks.filter(isAskReadyForOwner).length;
  return (
    <section
      aria-label={gt`Open asks`}
      className="mt-1 min-w-0 border-t border-border/60 pt-2 text-xs"
    >
      <header className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-foreground">
          <T>Open asks</T>
        </h3>
        <span className="shrink-0 tabular-nums text-muted-foreground">{gt`${{ ready }} ready`}</span>
      </header>
      <ul>
        {asks.map((ask) => (
          <SidebarAskRow
            key={ask.id}
            thread={thread}
            ask={ask}
            canReply={canOperate && listing.supportsAskReplies === true && !hasPendingUserInput}
            navigate={navigate}
          />
        ))}
      </ul>
    </section>
  );
}
