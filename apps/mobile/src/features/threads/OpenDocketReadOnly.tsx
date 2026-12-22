import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createOpenDocketAtoms,
  openDocketExchangeCopy,
  openDocketTriggerSender,
  orderOpenAsks,
  linkedRequestDecision,
  linkedRequestStatus,
} from "@t3tools/client-runtime/state/lastcode-open-docket";
import {
  AuthOrchestrationReadScope,
  type LastCodeOpenDocketSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useNavigation } from "@react-navigation/native";
import { msg, part, plural, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveThreadLink, useProject, useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useOpenThreadLink } from "./useOpenThreadLink";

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

function useExchangeMarkdown(thread: ScopedThreadRef) {
  const { environmentId, threadId } = thread;
  const navigation = useNavigation();
  const shell = useThreadShell(thread);
  const project = useProject(
    shell?.projectId ? scopeProjectRef(environmentId, shell.projectId) : null,
  );
  const workspaceRoot = shell?.worktreePath ?? project?.workspaceRoot ?? null;
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const openThreadLink = useOpenThreadLink(environmentId);
  const openPullRequest = useOpenPullRequest();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const onLinkPress = (href: string) => {
    const threadLink = parseThreadLinkHref(href);
    if (threadLink) {
      const target = resolveThreadLink(
        (atom) => appAtomRegistry.get(atom),
        threadLink,
        environmentId,
      );
      if (target) openThreadLink(target);
      return;
    }
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      if (link.href) void openPullRequest(link.href);
      return;
    }
    const path = resolveFileLinkPath(workspaceRoot, link.path, config?.homeDirectory);
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(environmentId),
      threadId: String(threadId),
      path: fileRoutePathSegments(resolveWorkspaceRelativeFilePath(workspaceRoot, path) ?? path),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (markdown: string) => (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={nativeTextStyle}
      onLinkPress={onLinkPress}
      {...(config?.environment.capabilities.windowsDrivePaths === undefined
        ? {}
        : { windowsDrivePaths: config.environment.capabilities.windowsDrivePaths })}
      preserveSoftBreaks
    />
  );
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
  const renderMarkdown = useExchangeMarkdown(thread);
  const result = useAtomValue(
    atoms.origin({
      environmentId: thread.environmentId,
      input: { askId: ask.id, historyRevision },
    }),
  );
  if (!AsyncResult.isSuccess(result))
    return (
      <AppText className="px-2 text-xs text-muted-foreground">
        {m(
          AsyncResult.isFailure(result)
            ? msg("Could not load the exchange.")
            : msg("Loading exchange…"),
        )}
      </AppText>
    );
  const origin = result.value;
  return (
    <View className="gap-2 rounded-md bg-muted p-2">
      {renderMarkdown(origin.detail)}
      {ask.state === "waiting" && origin.waitsOn ? (
        <>
          <AppText className="text-xs text-muted-foreground">
            {m(openDocketExchangeCopy.waitsOn)}
          </AppText>
          {renderMarkdown(origin.waitsOn)}
        </>
      ) : null}
      <AppText className="font-t3-bold text-xs text-foreground">
        {m(
          ask.source === "detector"
            ? openDocketExchangeCopy.detected
            : openDocketExchangeCopy.opened,
        )}
      </AppText>
      <AppText className="font-t3-bold text-xs text-foreground">
        {m(openDocketExchangeCopy.turnStartedBy)}
      </AppText>
      {origin.trigger === null ? null : (
        <AppText className="text-xs text-muted-foreground">
          {m(openDocketTriggerSender(origin.trigger))}
          {origin.trigger.senderTitle === null ? "" : ` · ${origin.trigger.senderTitle}`}
        </AppText>
      )}
      {origin.trigger === null ? (
        <AppText className="text-xs text-muted-foreground">
          {m(msg("The triggering message is unavailable."))}
        </AppText>
      ) : origin.trigger.text ? (
        renderMarkdown(origin.trigger.text)
      ) : null}
      {origin.trigger?.attachments.length ? (
        <AppText className="text-xs text-muted-foreground">
          {origin.trigger.attachments.map(({ name }) => name).join("\n")}
        </AppText>
      ) : null}
      <AppText className="font-t3-bold text-xs text-foreground">{m(msg("Agent response"))}</AppText>
      {origin.response === null ? (
        <AppText className="text-xs text-muted-foreground">
          {m(
            origin.missingResponse
              ? msg("The agent response is unavailable.")
              : msg("The agent is still working on this response."),
          )}
        </AppText>
      ) : (
        renderMarkdown(origin.response.text)
      )}
      {origin.unblocks === null ? null : (
        <>
          <AppText className="font-t3-bold text-xs text-foreground">
            {m(msg("What it unblocks"))}
          </AppText>
          {renderMarkdown(origin.unblocks)}
        </>
      )}
    </View>
  );
}

function Listing({
  thread,
  keyboardVisible,
}: {
  thread: ScopedThreadRef;
  keyboardVisible: boolean;
}) {
  const m = useMessages();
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
    <View className="mx-3 mb-1 rounded-lg border border-border bg-background">
      {keyboardVisible ? (
        <AppText className="px-2 py-1 text-xs text-foreground">{label}</AppText>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showList }}
          className="min-h-9 justify-center px-2"
          onPress={() => setExpanded(!expanded)}
        >
          <AppText className="font-t3-bold text-xs text-foreground">{label}</AppText>
        </Pressable>
      )}
      {showList ? (
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: 220 }}
        >
          {orderOpenAsks(asks).map((ask) => (
            <View key={ask.id} className="gap-1 px-2 pb-1">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: selected === ask.id }}
                className="min-h-9 flex-row items-center justify-between gap-2"
                onPress={() => setSelected(selected === ask.id ? null : ask.id)}
              >
                <AppText className="shrink text-xs text-foreground">{ask.title}</AppText>
                <AppText className="text-xs text-muted-foreground">
                  {m(statuses[ask.state])}
                </AppText>
              </Pressable>
              {ask.requestLink === undefined ? null : (
                <AppText className="text-xs text-muted-foreground">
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
                </AppText>
              )}
              {selected === ask.id ? (
                <Exchange thread={thread} ask={ask} historyRevision={historyRevision} />
              ) : null}
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

function AuthorizedListing({
  thread,
  keyboardVisible,
}: {
  thread: ScopedThreadRef;
  keyboardVisible: boolean;
}) {
  const canRead = useEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope);
  return canRead ? <Listing thread={thread} keyboardVisible={keyboardVisible} /> : null;
}

export function OpenDocketReadOnly({
  threadRef,
  keyboardVisible,
}: {
  threadRef: ScopedThreadRef | null;
  keyboardVisible: boolean;
}) {
  return threadRef === null ? null : (
    <AuthorizedListing
      key={scopedThreadKey(threadRef)}
      thread={threadRef}
      keyboardVisible={keyboardVisible}
    />
  );
}
