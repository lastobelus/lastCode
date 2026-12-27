import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import { mSource } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { RunStopPresentation } from "@t3tools/client-runtime/state/thread-execution";
import { backgroundWorkNowItems, runStopNowItem } from "./ThreadActivityBanners";
import { LastCodeThreadNow } from "./LastCodeThreadNow";
import "../../index.css";

const settings = vi.hoisted(() => ({ hover: false }));
vi.mock("../../hooks/useSettings", () => ({
  useClientSetting: () => settings.hover,
}));

function setup() {
  settings.hover = false;
  const environmentId = EnvironmentId.make("current-work-environment");
  const threadId = ThreadId.make("current-work-thread");
  const watch: OrchestrationV2PendingBackgroundTask = {
    taskId: "pull-request-watch:github.com/example/project#526",
    kind: "monitor",
    description: "Watching pull request #526",
    awaited: true,
  };
  const subagents: OrchestrationV2PendingBackgroundTask[] = [
    {
      taskId: "review-permissions",
      kind: "subagent",
      description: "Review permissions",
      childThreadId: ThreadId.make("permissions-thread"),
    },
    {
      taskId: "check-hover",
      kind: "subagent",
      description: "Check hover behavior",
      childThreadId: ThreadId.make("hover-thread"),
    },
  ];
  const openThread = vi.fn();
  const forceStop = vi.fn();
  function view(
    tasks: OrchestrationV2PendingBackgroundTask[],
    stop: RunStopPresentation | null = null,
  ) {
    const stopItem = stop
      ? runStopNowItem({
          resolve: mSource,
          locale: undefined,
          environmentId,
          threadId,
          stop,
          canForceStop: true,
          forceStopping: false,
          onForceStop: forceStop,
        })
      : null;
    return (
      <div style={{ width: 600, maxWidth: "100%" }}>
        <LastCodeThreadNow
          attention={stop?.state === "unresponsive" ? stopItem : null}
          goal={null}
          work={
            stop?.state === "stopping"
              ? stopItem
              : backgroundWorkNowItems({
                  environmentId,
                  threadId,
                  tasks,
                  turnItems: [],
                  locale: undefined,
                  stopDisabled: false,
                  stopping: false,
                  onStop: async () => {},
                  onOpenThread: openThread,
                }).background
          }
          tasks={tasks}
          turnItems={[]}
          onOpenThread={openThread}
        />
      </div>
    );
  }
  return { watch, subagents, openThread, forceStop, view };
}

it("keeps text hover off by default while info click and hover still reveal details", async () => {
  const { view, watch } = setup();
  await using screen = await render(view([watch]));
  await userEvent.hover(screen.getByText("Waiting · Watching pull request #526", { exact: true }));
  await expect.element(page.getByRole("dialog", { name: "Current work" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show work details" }));
  await expect.element(page.getByRole("dialog", { name: "Current work" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog", { name: "Current work" })).not.toBeInTheDocument();
  await userEvent.hover(screen.getByText("Waiting · Watching pull request #526", { exact: true }));
  await userEvent.hover(screen.getByRole("button", { name: "Show work details" }));
  await expect.element(page.getByRole("dialog", { name: "Current work" })).toBeVisible();
});

it("opens the same full list on status text hover when enabled, including long names", async () => {
  const { view, subagents } = setup();
  settings.hover = true;
  const longName = "Review every permission boundary for background commands and PR watches";
  subagents[1] = { ...subagents[1]!, description: longName };
  await using screen = await render(view(subagents));
  await userEvent.hover(screen.getByText("Waiting on 2 subagents", { exact: true }));
  const details = page.getByRole("dialog", { name: "Current work" });
  await expect.element(details.getByText(longName, { exact: true })).toBeVisible();
  await userEvent.click(details.getByRole("button", { name: "Open thread" }).last());
});

it("shows an awaited PR watch until the monitor is removed", async () => {
  const { view, watch } = setup();
  await using screen = await render(view([watch]));
  await expect
    .element(screen.getByText("Waiting · Watching pull request #526", { exact: true }))
    .toBeVisible();
  await screen.rerender(view([]));
  expect(screen.container.querySelector("[data-lastcode-current-work]")).toBeNull();
});

it.each(["alone", "background"] as const)(
  "keeps Stopping and its timer visible with %s work",
  async (scenario) => {
    const { view, watch } = setup();
    const tasks = scenario === "background" ? [watch] : [];
    const requestedAt = "2026-10-01T12:00:00.000Z";
    await using screen = await render(
      view(tasks, {
        state: "stopping",
        runId: RunId.make("stopping-run"),
        requestedAt,
        background: tasks.length > 0,
      }),
    );
    await expect.element(screen.getByText("Stopping", { exact: true })).toBeVisible();
    const timer = screen
      .getByText("Stopping", { exact: true })
      .element()
      .closest("[data-thread-now-line]")!
      .querySelector<HTMLElement>(".tabular-nums")!;
    await expect.element(timer).toBeVisible();
    await vi.waitFor(() => expect(timer.textContent).toMatch(/\d+[hms]/));
    if (tasks.length > 0) {
      const button = screen.getByRole("button", { name: "Show work details" });
      await userEvent.click(button);
      const details = page.getByRole("dialog", { name: "Current work" });
      await expect.element(details.getByText(watch.description!, { exact: true })).toBeVisible();
    }
    await screen.rerender(view([]));
    await expect.element(screen.getByText("Stopping", { exact: true })).not.toBeInTheDocument();
  },
);

it("keeps the unresponsive warning and Force stop reachable alongside background details", async () => {
  const { view, watch, forceStop } = setup();
  await using screen = await render(
    view([watch], {
      state: "unresponsive",
      runId: RunId.make("unresponsive-run"),
      requestedAt: "2026-10-01T12:00:00.000Z",
      background: false,
    }),
  );
  await vi.waitFor(() =>
    expect(screen.getByRole("alert").element().textContent).toContain(
      "Agent not responding to Stop",
    ),
  );
  await expect
    .element(screen.getByRole("button", { name: "Force stop", exact: true }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Force stop", exact: true }));
  expect(forceStop).toHaveBeenCalledOnce();
  await userEvent.click(screen.getByRole("button", { name: "Show work details" }));
  const details = page.getByRole("dialog", { name: "Current work" });
  await expect.element(details.getByText(watch.description!, { exact: true })).toBeVisible();
});
