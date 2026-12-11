import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { orderOpenAsks } from "@t3tools/client-runtime/state/lastcode-open-docket";
import {
  EnvironmentId,
  LastCodeOpenDocketAskId,
  RuntimeRequestId,
  ThreadId,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { filterLinkedChildApprovals } from "./linkedChildApprovals";
import { undoRowVisible } from "./OpenDocketStrip.logic";

const createdAt = "2026-01-01T12:00:00.000Z";
const sample = (
  id: string,
  state: LastCodeOpenDocketSummary["state"],
): LastCodeOpenDocketSummary => ({
  id: LastCodeOpenDocketAskId.make(id),
  state,
  version: 1,
  blocking: false,
  title: id,
  source: state === "draft" ? "detector" : "agent",
  createdAt,
  updatedAt: createdAt,
});

it("orders ready, waiting, and detector drafts with stable ties", () => {
  const asks = [
    sample("f", "draft"),
    sample("c", "ready"),
    sample("a", "waiting"),
    sample("b", "ready"),
  ];
  expect(orderOpenAsks(asks).map(({ id }) => id)).toEqual(["b", "c", "a", "f"]);
});

it("keeps Undo for its own change and cannot revive it after reopening and closing again", () => {
  const beforeDone = 5;
  expect(undoRowVisible(5, beforeDone)).toBe(true);
  expect(undoRowVisible(6, beforeDone)).toBe(true);
  expect(undoRowVisible(7, beforeDone)).toBe(false);
  expect(undoRowVisible(8, beforeDone)).toBe(false);
});

it("hides only approvals represented by the strip in the exact target environment and thread", () => {
  const source = scopeThreadRef(EnvironmentId.make("home"), ThreadId.make("parent"));
  const child = scopeThreadRef(source.environmentId, ThreadId.make("child"));
  const peer = scopeThreadRef(EnvironmentId.make("peer"), child.threadId);
  const requestId = RuntimeRequestId.make("read");
  const entries = [child, peer].map((thread) => ({
    title: "Child",
    thread,
    approval: {
      requestId,
      requestKind: "file-read" as const,
      responseCapability: "live" as const,
      createdAt,
    },
  }));
  expect(filterLinkedChildApprovals(entries, null, source)).toEqual(entries);
  expect(
    filterLinkedChildApprovals(
      entries,
      {
        asks: [
          {
            ...sample("a", "ready"),
            notificationFailed: false,
            requestLink: {
              environmentId: null,
              threadId: child.threadId,
              environmentLabel: null,
              threadTitle: null,
              requests: [{ id: requestId, status: "pending", decision: null }],
            },
          },
        ],
        revision: 1,
        historyRevision: "1:0",
        closedCount: 0,
        hasUndeliveredNotice: false,
      },
      source,
    ),
  ).toEqual([entries[1]]);
});
