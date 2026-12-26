import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createOpenDocketAtoms,
  openDocketExchangeCopy,
  openDocketResponseItem,
  openDocketTriggerSender,
  orderOpenAsks,
  linkedRequestDecision,
  linkedRequestStatus,
} from "@t3tools/client-runtime/state/lastcode-open-docket";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type {
  LastCodeOpenDocketOrigin,
  LastCodeOpenDocketSummary,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View, useKeyboardInset } from "nitro-ui-renderer";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const atoms = createOpenDocketAtoms(connectionAtomRuntime);
const statuses = {
  draft: msg("First detected"),
  ready: msg("Ready"),
  waiting: msg("Waiting"),
  done: msg("Done"),
  dismissed: msg("Dismissed"),
  resolved: msg("Resolved"),
  dropped: msg("Dropped"),
};

function ResponseMarkdown({
  thread,
  response,
}: {
  thread: ScopedThreadRef;
  response: NonNullable<LastCodeOpenDocketOrigin["response"]>;
}) {
  const reply = useAtomValue(environmentThreadDetails.quietVisibleTurnItemsAtom(thread), (items) =>
    openDocketResponseItem(items, response.id),
  );
  return <MessageMarkdown text={response.text} threadRef={thread} reply={reply} />;
}

function Exchange({
  thread,
  ask,
  historyRevision,
}: {
  thread: ScopedThreadRef;
  ask: LastCodeOpenDocketSummary;
  historyRevision: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  const result = useAtomValue(
    atoms.origin({
      environmentId: thread.environmentId,
      input: { askId: ask.id, historyRevision },
    }),
  );
  if (!AsyncResult.isSuccess(result))
    return (
      <Text fontSize={12} color={theme.muted}>
        {m(
          AsyncResult.isFailure(result)
            ? msg("Could not load the exchange.")
            : msg("Loading exchange…"),
        )}
      </Text>
    );
  const origin = result.value;
  return (
    <View layout={{ gap: 4, padding: 8 }} style={{ background: theme.cardAlt, cornerRadius: 8 }}>
      <MessageMarkdown text={origin.detail} threadRef={thread} />
      {ask.state === "waiting" && origin.waitsOn ? (
        <>
          <Text fontSize={12} color={theme.muted}>
            {m(openDocketExchangeCopy.waitsOn)}
          </Text>
          <MessageMarkdown text={origin.waitsOn} threadRef={thread} />
        </>
      ) : null}
      <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
        {m(
          ask.source === "detector"
            ? openDocketExchangeCopy.detected
            : openDocketExchangeCopy.opened,
        )}
      </Text>
      <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
        {m(openDocketExchangeCopy.turnStartedBy)}
      </Text>
      {origin.trigger === null ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(openDocketTriggerSender(origin.trigger))}
          {origin.trigger.senderTitle === null ? "" : ` · ${origin.trigger.senderTitle}`}
        </Text>
      )}
      {origin.trigger === null ? (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("The triggering message is unavailable."))}
        </Text>
      ) : origin.trigger.text ? (
        <MessageMarkdown text={origin.trigger.text} threadRef={thread} />
      ) : null}
      {origin.trigger?.attachments.length ? (
        <Text fontSize={12} color={theme.muted}>
          {origin.trigger.attachments.map(({ name }) => name).join("\n")}
        </Text>
      ) : null}
      <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
        {m(msg("Agent response"))}
      </Text>
      {origin.response === null ? (
        <Text fontSize={12} color={theme.muted}>
          {m(
            origin.missingResponse
              ? msg("The agent response is unavailable.")
              : msg("The agent is still working on this response."),
          )}
        </Text>
      ) : (
        <ResponseMarkdown response={origin.response} thread={thread} />
      )}
      {origin.unblocks === null ? null : (
        <>
          <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
            {m(msg("What it unblocks"))}
          </Text>
          <MessageMarkdown text={origin.unblocks} threadRef={thread} />
        </>
      )}
    </View>
  );
}

function Listing({ thread }: { thread: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  const keyboardVisible = useKeyboardInset() > 0;
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const result = useAtomValue(
    atoms.open({ environmentId: thread.environmentId, input: { threadId: thread.threadId } }),
  );
  if (!AsyncResult.isSuccess(result) || result.value.asks.length === 0) return null;
  const { asks, historyRevision } = result.value;
  const count = asks.length;
  const showList = expanded && !keyboardVisible;
  const label = m(
    msg`${plural({ count }, { one: part`${{ count }} open ask`, other: part`${{ count }} open asks` })}`,
  );
  return (
    <View
      layout={{ paddingHorizontal: 8, gap: 4, borderWidth: 1 }}
      style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 8 }}
    >
      {keyboardVisible ? (
        <Text fontSize={12} color={theme.foreground}>
          {label}
        </Text>
      ) : (
        <Pressable
          layout={{ minHeight: 36, justifyContent: "center" }}
          onPress={() => setExpanded(!expanded)}
        >
          <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
            {label}
          </Text>
        </Pressable>
      )}
      {showList ? (
        <ScrollView
          layout={{ maxHeight: 220 }}
          contentInsetAdjustmentBehavior="never"
          isNestedScrollingEnabled
        >
          <ScrollViewContent layout={{ gap: 4 }}>
            {orderOpenAsks(asks).map((ask) => (
              <View key={ask.id}>
                <Pressable
                  layout={{ minHeight: 36, flexDirection: "row", alignItems: "center", gap: 6 }}
                  onPress={() => setSelected(selected === ask.id ? null : ask.id)}
                >
                  <Text fontSize={12} color={theme.foreground} layout={{ flex: 1 }}>
                    {ask.title}
                  </Text>
                  <Text fontSize={12} color={theme.muted}>
                    {m(statuses[ask.state])}
                  </Text>
                </Pressable>
                {ask.requestLink === undefined ? null : (
                  <Text fontSize={12} color={theme.muted}>
                    {[
                      ...(ask.requestLink.requests?.length
                        ? ask.requestLink.requests.map(({ status, decision }) =>
                            m(
                              status === "answered" && decision !== null
                                ? linkedRequestDecision[decision]
                                : linkedRequestStatus[status],
                            ),
                          )
                        : [m(linkedRequestStatus.unavailable)]),
                      ask.requestLink.threadTitle ?? ask.requestLink.threadId,
                      ask.requestLink.environmentLabel ??
                        ask.requestLink.environmentId ??
                        thread.environmentId,
                    ].join(" · ")}
                  </Text>
                )}
                {selected === ask.id ? (
                  <Exchange thread={thread} ask={ask} historyRevision={historyRevision} />
                ) : null}
              </View>
            ))}
          </ScrollViewContent>
        </ScrollView>
      ) : null}
    </View>
  );
}

export function OpenDocketReadOnly({ threadRef }: { threadRef: ScopedThreadRef }) {
  const canRead = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationReadScope);
  return canRead ? <Listing key={scopedThreadKey(threadRef)} thread={threadRef} /> : null;
}
