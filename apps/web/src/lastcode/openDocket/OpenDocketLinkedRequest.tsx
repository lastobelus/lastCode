import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  linkedRequestDecision,
  linkedRequestStatus,
} from "@t3tools/client-runtime/state/lastcode-open-docket";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type {
  LastCodeOpenDocketListedAsk,
  LastCodeOpenDocketRequestLink,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link, useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { useState } from "react";
import { ApprovalText } from "~/components/chat/ApprovalText";
import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "~/components/chat/PushHooksApprovalDetails";
import { useEnvironment } from "~/state/environments";
import { linkedThreadRouteParams } from "~/linkedThreadSurface";
import type { AppRouter } from "~/router";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { useEnvironmentScope } from "~/state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { safeThreadRouteParams } from "~/threadRoutes";

const noLiveRequests = Atom.make(null);
const requestEnded = ({ status }: NonNullable<LastCodeOpenDocketRequestLink["requests"]>[number]) =>
  status === "cancelled" || status === "expired";
const liveRequestsAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(threadKey);
    if (ref === null) return null;
    const state = get(environmentThreadDetails.stateAtom(ref));
    return state.status === "live" &&
      state.authorization === "allowed" &&
      Option.isNone(state.error)
      ? get(environmentThreadDetails.pendingRequestsAtom(ref))
      : null;
  }).pipe(Atom.setIdleTTL(0)),
);

function LinkedApproval({
  approval,
  target,
  canAct,
  compact,
}: {
  approval: ThreadPendingApproval;
  target: ScopedThreadRef;
  canAct: boolean;
  compact: boolean;
}) {
  const m = useMessages();
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = approval.responseCapability === "live";
  return (
    <div className="min-w-0 space-y-1">
      {approval.pushHooks ? (
        <>
          <p>{m(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {!compact && approval.appName ? (
        <p className="text-muted-foreground">{approval.appName}</p>
      ) : null}
      {!compact && approval.reason ? (
        <p className="text-muted-foreground">{approval.reason}</p>
      ) : null}
      {approval.fullAccessOverride ? (
        <p className="text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
        </p>
      ) : null}
      {!live ? (
        <p className="text-warning">
          {m(
            msg(
              "The agent in this thread has stopped. Interrupt or restart the thread to respond.",
            ),
          )}
        </p>
      ) : null}
      {canAct && live ? (
        <div
          className={
            compact
              ? "flex flex-wrap gap-1 [&_button]:min-h-5 [&_button]:px-1.5 [&_button]:py-0.5 [&_button]:text-xs"
              : "flex flex-wrap gap-2"
          }
        >
          <ComposerPendingApprovalActions
            environmentId={target.environmentId}
            requestId={approval.requestId}
            isResponding={responding}
            canRespond
            options={approval.options}
            onRespondToApproval={async (requestId, decision) => {
              if (responding) return;
              setResponding(true);
              setError(null);
              const result = await respond({
                environmentId: target.environmentId,
                input: { threadId: target.threadId, requestId, decision },
              });
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                const failure = squashAtomCommandFailure(result);
                setError(
                  failure instanceof Error
                    ? failure.message
                    : m(msg("Failed to submit approval decision.")),
                );
              }
              setResponding(false);
            }}
          />
        </div>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function OpenDocketLinkedRequest({
  source,
  link,
  reason,
  compact = false,
}: {
  source: ScopedThreadRef;
  link: LastCodeOpenDocketRequestLink;
  reason: LastCodeOpenDocketListedAsk["linkReason"];
  compact?: boolean;
}) {
  const m = useMessages();
  const target = scopeThreadRef(link.environmentId ?? source.environmentId, link.threadId);
  const routeParams = safeThreadRouteParams(useRouter<AppRouter>(), target);
  const environment = useEnvironment(target.environmentId);
  const connected = environment?.connection.phase === "connected";
  const canRead = useEnvironmentScope(target.environmentId, AuthOrchestrationReadScope);
  const canAct = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(target));
  const hasCandidate = link.requests?.some(
    ({ status }) => status === "pending" || status === "unavailable",
  );
  const pending = useAtomValue(
    connected && canRead && shell?.hasPendingApprovals && hasCandidate
      ? liveRequestsAtom(scopedThreadKey(target))
      : noLiveRequests,
  );
  const label = environment?.label ?? link.environmentLabel ?? target.environmentId;
  const title = shell?.title ?? link.threadTitle ?? target.threadId;
  const opener = useLinkedThreadOpener(source, { ...target, label }, title);
  const linkClass = "break-words font-medium text-primary underline-offset-2 hover:underline";
  const endedRequests = link.requests?.filter(requestEnded) ?? [];
  return (
    <div
      className={
        compact ? "mt-1 min-w-0 space-y-1" : "mx-2 mb-1 space-y-1 border-l border-border pl-3"
      }
    >
      {endedRequests.map(({ id, status }) => (
        <p key={id} className="font-medium text-foreground">
          {m(linkedRequestStatus[status])}
        </p>
      ))}
      <div className="flex flex-wrap items-baseline gap-x-2">
        {routeParams === null ? (
          <span className="break-words font-medium text-foreground">{title}</span>
        ) : link.environmentId !== null && opener?.mode === "linked" ? (
          <Link
            to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
            params={linkedThreadRouteParams({
              viaEnvironmentId: source.environmentId,
              ...routeParams,
            })}
            className={linkClass}
          >
            {title}
          </Link>
        ) : (
          <Link to="/$environmentId/$threadId" params={routeParams} className={linkClass}>
            {title}
          </Link>
        )}
        <span className="break-all text-muted-foreground">{label}</span>
      </div>
      {link.requests?.length ? (
        link.requests
          .filter((request) => !requestEnded(request))
          .map(({ id, status, decision }) => {
            const approval =
              status === "pending" || status === "unavailable"
                ? pending?.approvals.find((entry) => entry.requestId === id)
                : undefined;
            const shown = approval !== undefined ? "pending" : status;
            return (
              <div key={id} className="space-y-1">
                <p className="text-muted-foreground">
                  {m(
                    shown === "answered" && decision !== null
                      ? linkedRequestDecision[decision]
                      : linkedRequestStatus[shown],
                  )}
                </p>
                {approval ? (
                  <LinkedApproval
                    approval={approval}
                    target={target}
                    canAct={canAct}
                    compact={compact}
                  />
                ) : null}
              </div>
            );
          })
      ) : (
        <p className="text-muted-foreground">{m(linkedRequestStatus.unavailable)}</p>
      )}
      {reason && endedRequests.length === 0 ? (
        <div className="space-y-1 whitespace-pre-wrap break-words text-muted-foreground">
          <p className="line-clamp-2">{reason.detail}</p>
          {reason.unblocks ? <p className="line-clamp-2">{reason.unblocks}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
