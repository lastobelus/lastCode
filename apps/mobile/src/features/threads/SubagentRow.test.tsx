import { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { ThreadFeedActivity } from "@t3tools/client-runtime/work-log/thread-feed";

const state = vi.hoisted(() => ({
  shells: new Map<string, unknown>(),
  liveAgents: [] as ReadonlyArray<OrchestrationV2Subagent>,
  connectedEnvironments: new Set<EnvironmentId>(),
  dispatch: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityRole,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    accessibilityRole?: "button" | "link";
  }) => (
    <button type="button" role={accessibilityRole} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string, select?: (value: unknown) => unknown) => {
    const value =
      atom === "config" ? { providers: [] } : { projection: { subagents: state.liveAgents } };
    return select ? select(value) : value;
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: state.dispatch }),
  useRoute: () => ({ name: "Thread" }),
  StackActions: { push: (name: string, params: unknown) => ({ type: "PUSH", name, params }) },
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { configValueAtom: () => "config" } }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { threadOutlineAtom: () => "thread" },
}));
vi.mock("../../state/linkedThread", () => ({
  useLinkedThreadReach: () => ({
    ownConnection: (environmentId: EnvironmentId) =>
      state.connectedEnvironments.has(environmentId) ? { connected: true } : undefined,
    isLinked: () => false,
  }),
}));
vi.mock("./use-visible-second-clock", () => ({ useVisibleElapsedClock: () => 0 }));
vi.mock("./thread-inspector-navigation", async () => ({
  ThreadInspectorNavigationContext: (await import("react")).createContext(null),
  useOpenThreadInspector: () => () => false,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => null,
  ProviderInstanceIcon: () => null,
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    ref === null ? null : (state.shells.get(`${ref.environmentId}/${ref.threadId}`) ?? null),
  useProject: () => null,
  useEnvironmentServerConfig: () => ({ providers: [] }),
  useServerConfigs: () => new Map(),
}));
import { ThreadSubagentGroup } from "./thread-subagent-group";

it.each([true, false])(
  "opens a completed timeline task directly only when connected: %s",
  (connected) => {
    state.shells.clear();
    state.connectedEnvironments.clear();
    state.dispatch.mockClear();
    const parentEnvironment = EnvironmentId.make("parent-environment");
    const remoteEnvironment = EnvironmentId.make("remote-environment");
    const parentId = ThreadId.make("parent");
    const childId = ThreadId.make("remote-child");
    const item: Extract<OrchestrationV2TurnItem, { type: "subagent" }> = {
      id: TurnItemId.make("task-item"),
      threadId: parentId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "subagent",
      subagentId: NodeId.make("task"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("remote"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      title: "Completed remote check",
      prompt: "Check the change",
      status: "completed",
      result: "Check passed",
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00Z"),
    };
    state.liveAgents = [
      {
        ...item,
        id: item.subagentId,
        parentNodeId: NodeId.make("parent-node"),
        createdBy: "agent",
        nativeTaskRef: null,
        model: null,
        remoteChild: {
          environmentId: remoteEnvironment,
          threadId: childId,
          label: "Remote environment",
        },
      },
    ];
    if (connected) state.connectedEnvironments.add(remoteEnvironment);
    const activity = {
      projectedItem: { item },
    } as ThreadFeedActivity;
    const reactGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
    using _actEnvironment = {
      [Symbol.dispose]: () => {
        reactGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
      },
    };
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <ThreadSubagentGroup
          entry={{
            type: "activity-group",
            id: "task",
            createdAt: DateTime.formatIso(item.updatedAt),
            runId: item.runId,
            activities: [activity],
          }}
          environmentId={parentEnvironment}
          onToggle={() => {}}
        />,
      ),
    );
    const card = container.querySelector("button");
    expect(card).not.toBeNull();
    expect(card!.disabled).toBe(false);
    act(() => card!.click());
    if (connected) {
      expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
        type: "PUSH",
        name: "Thread",
        params: { environmentId: remoteEnvironment, threadId: childId },
      });
    } else {
      expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
        type: "PUSH",
        name: "LinkedThread",
        params: {
          environmentId: remoteEnvironment,
          threadId: childId,
          viaEnvironmentId: parentEnvironment,
          label: "Remote environment",
          title: "Completed remote check",
        },
      });
    }
  },
);
