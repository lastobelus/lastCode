import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
} from "./composerThreadItems.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);

  const crowded = [
    ...["web-a", "web-b", "web-c", "web-d", "web-e"].map((name) => ({
      ...project,
      id: ProjectId.make(name),
      title: name,
      workspaceRoot: `/work/${name}`,
    })),
    { ...project, id: ProjectId.make("web"), title: "Web", workspaceRoot: "/work/site" },
    { ...project, id: ProjectId.make("folder"), title: "Site", workspaceRoot: "/work/web" },
  ];
  expect(
    matchComposerProjectItems({ projects: crowded, environmentId, query: "web" }).map(
      (item) => item.label,
    ),
  ).toEqual(["Web", "Site", "web-a", "web-b", "web-c"]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks authorized mentions while excluding departed and delegated copies", () => {
  const items = matchComposerThreadItems({
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("remote-delegate", "Model task", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-parent"),
          threadId: ThreadId.make("parent"),
          title: "Model task",
        },
      }),
      shell("departed", "Model handoff", {
        handoff: {
          handoffId: "h-1",
          state: "departed",
          environmentId: EnvironmentId.make("env-dest"),
          label: "Dest",
          threadId: ThreadId.make("dest"),
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    candidates: [shell("gap-candidate", "Monitor deployment logs")],
    environmentId,
    allowedEnvironmentIds: new Set([environmentId]),
    excludeThread: null,
    query: "model",
  });
  const ids = items.map((item) => item.thread.threadId);
  expect(new Set(ids)).toEqual(new Set(["word", "subagent", "newer-mid-word", "gap-candidate"]));
  // Fuzzysort favors the title prefix over a later word boundary; activity is not a boost.
  expect(ids.indexOf(ThreadId.make("subagent"))).toBeLessThan(ids.indexOf(ThreadId.make("word")));
  expect(ids.indexOf(ThreadId.make("word"))).toBeLessThan(
    ids.indexOf(ThreadId.make("gap-candidate")),
  );
});

it("offers the composer thread's own used side chats, but not other threads' side chats", () => {
  const sideChatOf = (parent: string) => ({
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "fork" as const,
    sideChat: true,
  });
  const latestUserMessageAt = "2026-10-22T00:00:00.000Z";
  const items = matchComposerThreadItems({
    shells: [
      shell("mine", "Why is the build slow?", { lineage: sideChatOf("main"), latestUserMessageAt }),
      shell("unused", "Slow side chat", { lineage: sideChatOf("main") }),
      shell("theirs", "Why is the test slow?", {
        lineage: sideChatOf("other"),
        latestUserMessageAt,
      }),
    ],
    environmentId,
    allowedEnvironmentIds: new Set([environmentId]),
    excludeThread: { environmentId, threadId: ThreadId.make("main") },
    query: "slow",
  });
  expect(items.map(({ thread, description }) => ({ id: thread.threadId, description }))).toEqual([
    { id: "mine", description: "Side chat" },
  ]);
});

it("offers authorized environments and keeps duplicate IDs scoped", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    shells: [
      shell("here", "Deploy script"),
      shell("here", "Deploy script", { environmentId: vps, projectTitle: "App" }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    allowedEnvironmentIds: new Set([environmentId, vps]),
    environmentLabels: new Map([[vps, "Hetzner VPS"]]),
    excludeThread: null,
    query: "deploy",
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    { thread: { environmentId, threadId: "here" }, label: "Deploy script", description: "Thread" },
    {
      thread: { environmentId: vps, threadId: "here" },
      label: "Deploy script",
      description: "App · Hetzner VPS",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    allowedEnvironmentIds: new Set([environmentId, vps]),
    environmentLabels: new Map([[vps, "Hetzner VPS"]]),
    excludeThread: { environmentId, threadId: ThreadId.make("same") },
    query: "deploy",
  });
  expect(sameIdItems.map(({ thread, description }) => ({ thread, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "same" },
      description: "Hetzner VPS",
    },
  ]);
});

it("excludes only the exact current scoped thread and retains archived subagent candidates", () => {
  const other = EnvironmentId.make("env-other");
  const archivedSubagent = shell("same", "Model review", {
    environmentId: other,
    archivedAt: "2026-10-20T00:00:00.000Z",
    lineage: {
      rootThreadId: ThreadId.make("root"),
      parentThreadId: ThreadId.make("root"),
      relationshipToParent: "subagent",
    },
  });
  const items = matchComposerThreadItems({
    shells: [shell("same", "Model review"), archivedSubagent],
    environmentId,
    allowedEnvironmentIds: new Set([environmentId, other]),
    excludeThread: { environmentId, threadId: ThreadId.make("same") },
    query: "model",
  });
  expect(items.map((item) => item.thread)).toEqual([{ environmentId: other, threadId: "same" }]);
  const candidate = {
    ...archivedSubagent,
    title: "Unrelated title",
    searchPullRequests: [
      {
        number: 42,
        title: "Reconnect bug",
        references: ["acme/app#42", "https://github.com/acme/app/pull/42"],
      },
    ],
  };
  const cached = shell("same", "Unrelated title", {
    environmentId: other,
    linkedPullRequest: {
      projectId: ProjectId.make("project"),
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
  });
  for (const shells of [[], [cached]]) {
    for (const query of ["#42", "Reconnect bug", "acme/app#42"]) {
      const matched = matchComposerThreadItems({
        shells,
        candidates: [candidate],
        environmentId,
        allowedEnvironmentIds: new Set([environmentId, other]),
        excludeThread: null,
        query,
      });
      expect(matched.map((item) => item.thread)).toEqual([
        { environmentId: other, threadId: "same" },
      ]);
    }
  }
});

it("deduplicates before limiting thread mentions to five and leaves blank queries empty", () => {
  const shells = Array.from({ length: 6 }, (_, index) =>
    shell(`candidate-${index}`, "Review notes"),
  );
  const input = {
    shells,
    candidates: [shell("candidate-0", "Review notes", { projectTitle: "Example project" })],
    environmentId,
    allowedEnvironmentIds: new Set([environmentId]),
    excludeThread: null,
  };
  const items = matchComposerThreadItems({ ...input, query: "review" });
  expect(items.map((item) => item.thread.threadId)).toEqual([
    "candidate-0",
    "candidate-1",
    "candidate-2",
    "candidate-3",
    "candidate-4",
  ]);
  expect(items[0]).toMatchObject({
    id: `thread:${environmentId}:candidate-0`,
    type: "thread",
    label: "Review notes",
    description: "Example project",
  });
  for (const query of ["", "   "]) {
    expect(matchComposerThreadItems({ ...input, query })).toEqual([]);
  }
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
    const labelsFor = (label: string, query: string) =>
      matchComposerEnvironmentItems({
        environments: [
          { environmentId: EnvironmentId.make("env-other"), label, machine: "laptop" },
        ],
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query,
      }).map((item) => item.label);
    expect(labelsFor("Ada’s MacBook Pro", "ada's")).toEqual(["Ada’s MacBook Pro"]);
    expect(labelsFor("Café Mac", "cafe")).toEqual(["Café Mac"]);
  });
});
