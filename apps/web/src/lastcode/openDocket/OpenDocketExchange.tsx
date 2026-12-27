import {
  openDocketExchangeCopy,
  openDocketResponseItem,
  openDocketTriggerSender,
} from "@t3tools/client-runtime/state/lastcode-open-docket";
import {
  agentDelegateWorktrees,
  agentWorkingDirectories,
  type AgentDirectoryGroup,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import type { LastCodeOpenDocketOrigin } from "@t3tools/contracts/lastcodeOpenDocket";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";
import ChatMarkdown from "~/components/ChatMarkdown";
import { threadPanelRoot } from "~/components/chat/ChatMarkdownMedia";
import { readEnvironmentThreadsWithFamily, readThreadTurnItems } from "~/state/entities";
import { openDocketCopy } from "./OpenDocketCopy";

function responseDirectories(
  thread: ScopedThreadRef,
  cwd: string,
  messageId: MessageId,
): ReadonlyArray<AgentDirectoryGroup> {
  const items = readThreadTurnItems(thread);
  const reply = openDocketResponseItem(items, messageId);
  if (!reply) return [];
  const visited = agentWorkingDirectories(items, reply, cwd);
  return [
    () => visited,
    async () =>
      agentDelegateWorktrees(
        items,
        reply,
        [cwd, ...visited],
        await readEnvironmentThreadsWithFamily(thread.environmentId, reply.sourceThreadId),
      ),
  ];
}

export function OpenDocketMarkdown({
  thread,
  cwd = threadPanelRoot(thread),
  text,
  className,
  responseId,
}: {
  thread: ScopedThreadRef;
  cwd?: string | undefined;
  text: string;
  className: string;
  responseId?: MessageId;
}) {
  return (
    <ChatMarkdown
      text={text}
      cwd={cwd}
      agentDirectories={
        cwd && responseId
          ? () => ({ worked: responseDirectories(thread, cwd, responseId) })
          : undefined
      }
      threadRef={thread}
      lineBreaks
      parseRawHtml={false}
      renderInsights={false}
      taskListDisabled
      headingLevelOffset={3}
      className={className}
    />
  );
}

export function OpenDocketExchange({
  thread,
  origin,
  waiting,
}: {
  thread: ScopedThreadRef;
  origin: LastCodeOpenDocketOrigin;
  waiting: boolean;
}) {
  const m = useMessages();
  const cwd = threadPanelRoot(thread);
  const { detail, trigger, response, unblocks, waitsOn } = origin;
  return (
    <>
      {waiting ? (
        <div>
          <span className="font-medium">
            {m(waitsOn ? openDocketExchangeCopy.waitsOn : openDocketCopy.waiting)}
          </span>
          {waitsOn ? (
            <OpenDocketMarkdown
              thread={thread}
              cwd={cwd}
              text={waitsOn}
              className="text-xs text-muted-foreground"
            />
          ) : null}
        </div>
      ) : null}
      <OpenDocketMarkdown thread={thread} cwd={cwd} text={detail} className="pb-4 text-xs" />
      <div className="space-y-2 border-s-2 border-border ps-2.5">
        <div>
          <p className="flex flex-wrap items-baseline gap-x-2 font-medium">
            {m(openDocketExchangeCopy.turnStartedBy)}
            {trigger === null ? null : (
              <span className="font-normal text-muted-foreground">
                {m(openDocketTriggerSender(trigger))}
                {trigger.senderTitle === null ? "" : ` · ${trigger.senderTitle}`}
              </span>
            )}
          </p>
          {trigger === null ? (
            <p className="text-muted-foreground">
              {m(msg("The triggering message is unavailable."))}
            </p>
          ) : (
            <OpenDocketMarkdown
              thread={thread}
              cwd={cwd}
              text={trigger.text}
              className="text-xs text-muted-foreground"
            />
          )}
          {trigger?.attachments.length ? (
            <ul className="break-words text-muted-foreground">
              {trigger.attachments.map(({ id, name }) => (
                <li key={id}>{name}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <div>
          <p className="font-medium">{m(msg("Agent response"))}</p>
          {response === null ? (
            <p className="text-muted-foreground">
              {m(
                origin.missingResponse
                  ? msg("The agent response is unavailable.")
                  : msg("The agent is still working on this response."),
              )}
            </p>
          ) : (
            <OpenDocketMarkdown
              thread={thread}
              cwd={cwd}
              text={response.text}
              responseId={response.id}
              className="mt-1 text-xs text-muted-foreground"
            />
          )}
        </div>
      </div>
      {unblocks === null ? null : (
        <div>
          <p className="font-medium">{m(msg("What it unblocks"))}</p>
          <OpenDocketMarkdown
            thread={thread}
            cwd={cwd}
            text={unblocks}
            className="text-xs text-muted-foreground"
          />
        </div>
      )}
    </>
  );
}
