import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import type { IssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as LastCodeRepositoryIdentityResolver from "../project/LastCodeRepositoryIdentityResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";
import * as LastCodeIssueService from "./LastCodeIssueService.ts";

const projectId = ProjectId.make("project");
const github = IssueTrackerKind.make("github");
const projectIdentity: RepositoryIdentity = {
  canonicalKey: "github.com/upstream/repo",
  locator: {
    source: "git-remote",
    remoteName: "upstream",
    remoteUrl: "https://github.com/upstream/repo.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "upstream",
  name: "repo",
  displayName: "upstream/repo",
  origin: {
    canonicalKey: "github.com/fork/repo",
    remoteUrl: "git@github.com-work:fork/Repo.git",
    displayName: "fork/Repo",
  },
};

function tracker(overrides: Partial<IssueTrackerApi> = {}): IssueTrackerApi {
  return {
    kind: github,
    capabilities: {
      create: true,
      edit: false,
      comment: true,
      labels: false,
      assignees: false,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: false,
    },
    getViewer: () => Effect.succeed("tester"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: () => Effect.die("Unexpected issue read"),
    getComments: () => Effect.die("Unexpected comment read"),
    ...overrides,
  };
}

function makeService(identity: RepositoryIdentity, api = tracker()) {
  const project: OrchestrationProjectShell = {
    id: projectId,
    title: "Repository",
    workspaceRoot: "/repo",
    repositoryIdentity: identity,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
  return IssueService.IssueService.pipe(
    Effect.provide(
      LastCodeIssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map()),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([api]),
            ),
            Layer.mock(ProjectService.ProjectService)({
              getShell: () => Effect.succeedSome(project),
              listShells: () => Effect.succeed([project]),
            }),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
          ),
        ),
      ),
    ),
  );
}

const createInput = { title: "A fixture issue", body: "", labels: [], assignees: [] };

describe("LastCode issue repositories", () => {
  it.live("refuses to file on hosted upstream when origin is a local path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const runner = yield* ProcessRunner.ProcessRunner;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      const git = (args: ReadonlyArray<string>) =>
        runner.run({ command: "git", args: ["-C", cwd, ...args] });
      const origin = `${cwd}/local-fork.git`;

      yield* git(["init"]);
      yield* git(["remote", "add", "upstream", "https://github.com/upstream/repo.git"]);
      yield* git(["remote", "add", "origin", origin]);
      const resolver = yield* LastCodeRepositoryIdentityResolver.make({});

      for (const remoteUrl of [origin, `file://${origin}`]) {
        yield* git(["remote", "set-url", "origin", remoteUrl]);
        const identity = yield* resolver.resolve(cwd, { refresh: true });
        expect(identity).toMatchObject({ canonicalKey: "github.com/upstream/repo" });
        expect(JSON.stringify(identity)).not.toContain("local-fork.git");
        const service = yield* makeService(
          identity!,
          tracker({
            create: () => Effect.die("Unexpected write to the parent tracker"),
          }),
        );
        expect((yield* service.list({ projectId, state: "open" })).scopes).toEqual([]);
        expect(
          yield* Effect.flip(
            service.create({
              projectId,
              tracker: github,
              host: "github.com",
              scope: "upstream/repo",
              ...createInput,
            }),
          ),
        ).toMatchObject({ reason: "tracker-unsupported" });
      }
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.effect("uses the fork for project scope, lists, and writable issue URLs", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const writes: string[] = [];
      const service = yield* makeService(
        projectIdentity,
        tracker({
          create: (input) =>
            Effect.sync(() => {
              writes.push(`create ${input.scope}`);
              return { key: "1", url: "https://github.com/fork/Repo/issues/1", displayKey: "#1" };
            }),
          comment: (input) =>
            Effect.sync(() => {
              writes.push(`comment ${input.scope}`);
            }),
          listIssues: (input) =>
            Effect.sync(() => {
              listed.push(input.scope);
              return { items: [], nextCursor: null };
            }),
        }),
      );
      const target = yield* service.projectScope(projectId);
      expect(target).toEqual({
        projectId,
        tracker: github,
        host: "github.com",
        scope: "fork/Repo",
      });
      yield* service.list({ projectId, state: "open" });
      expect(listed).toEqual(["fork/Repo"]);
      expect(
        yield* service.resolveUrl("https://github.com/fork/Repo/issues/1", projectId),
      ).toMatchObject({ scope: "fork/Repo", writable: true });
      const created = yield* service.create({ ...target, ...createInput });
      yield* service.comment({ ...target, key: created.key, body: "A fixture comment" });

      const parent = yield* service.resolveUrl(
        "https://github.com/upstream/repo/issues/1",
        projectId,
      );
      expect(parent).toMatchObject({ scope: "upstream/repo", writable: false });
      for (const write of [
        service.create({ ...parent, ...createInput }),
        service.comment({ ...parent, body: "A fixture comment" }),
        service.setState({ ...parent, state: "closed" }),
      ]) {
        expect(yield* Effect.flip(write.pipe(Effect.asVoid))).toMatchObject({
          reason: "read-only",
        });
      }
      expect(writes).toEqual(["create fork/Repo", "comment fork/Repo"]);
    }),
  );

  it.effect("refuses upstream writes when the origin is unknown or ambiguous", () =>
    Effect.gen(function* () {
      for (const origin of [
        {
          canonicalKey: "code.example.test/fork/repo",
          remoteUrl: "https://code.example.test/fork/repo.git",
        },
        {
          canonicalKey: projectIdentity.canonicalKey,
          remoteUrl: "https://github.com:8443/upstream/repo.git",
        },
      ]) {
        const service = yield* makeService({ ...projectIdentity, origin });
        expect((yield* service.list({ projectId, state: "open" })).scopes).toEqual([]);
        expect(
          yield* Effect.flip(
            service.create({
              projectId,
              tracker: github,
              host: "github.com",
              scope: "upstream/repo",
              ...createInput,
            }),
          ),
        ).toMatchObject({ reason: "tracker-unsupported" });
      }
    }),
  );

  it.effect("returns the fork's error when its issue tracker is disabled", () =>
    Effect.gen(function* () {
      const attempted: string[] = [];
      const service = yield* makeService(
        projectIdentity,
        tracker({
          create: (input) =>
            Effect.sync(() => attempted.push(input.scope)).pipe(
              Effect.andThen(
                Effect.fail(
                  new IssueTrackerError({
                    tracker: github,
                    operation: "create",
                    reason: "failed",
                    detail: "Issues are disabled on this repository.",
                  }),
                ),
              ),
            ),
        }),
      );
      const target = yield* service.projectScope(projectId);
      expect(yield* Effect.flip(service.create({ ...target, ...createInput }))).toMatchObject({
        detail: "Issues are disabled on this repository.",
      });
      expect(attempted).toEqual(["fork/Repo"]);
    }),
  );

  it.effect("keeps the canonical target for an origin with no fork identity", () =>
    Effect.gen(function* () {
      const { origin: _, ...identity } = projectIdentity;
      const service = yield* makeService({
        ...identity,
        locator: { ...identity.locator, remoteName: "origin" },
      });
      expect(yield* service.projectScope(projectId)).toMatchObject({ scope: "upstream/repo" });
    }),
  );

  it.effect("uses a different host's tracker and scope when origin is on that host", () =>
    Effect.gen(function* () {
      const gitlab = IssueTrackerKind.make("gitlab");
      const service = yield* makeService(
        { ...projectIdentity, origin: { canonicalKey: "gitlab.com/fork/mirror" } },
        tracker({ kind: gitlab }),
      );
      expect(yield* service.projectScope(projectId)).toMatchObject({
        tracker: gitlab,
        host: "gitlab.com",
        scope: "fork/mirror",
      });
    }),
  );

  it.effect("uses the provider discovered for a self-hosted origin", () =>
    Effect.gen(function* () {
      const origin = {
        canonicalKey: "code.example.test/fork/repo",
        remoteUrl: "https://code.example.test/fork/repo.git",
        provider: SourceControlProviderKind.make("github"),
      };
      const service = yield* makeService({ ...projectIdentity, origin });
      expect(yield* service.projectScope(projectId)).toMatchObject({
        tracker: github,
        host: "code.example.test",
        scope: "fork/repo",
      });
    }),
  );

  it.effect("addresses SSH forks on their web host, including existing parent links", () =>
    Effect.gen(function* () {
      const forgejo = IssueTrackerKind.make("forgejo");
      const origin = {
        canonicalKey: "fork-ssh/fork/repo",
        remoteUrl: "git@fork-ssh:fork/repo.git",
        provider: SourceControlProviderKind.make("forgejo"),
        webUrl: "https://forgejo.example.test:8443/fork/repo",
      };
      const service = yield* makeService(
        {
          ...projectIdentity,
          canonicalKey: "parent-ssh/upstream/repo",
          locator: { ...projectIdentity.locator, remoteUrl: "git@parent-ssh:upstream/repo.git" },
          provider: origin.provider,
          webUrl: "https://forgejo.example.test:8443/upstream/repo",
          origin,
        },
        tracker({ kind: forgejo }),
      );
      expect(yield* service.projectScope(projectId)).toMatchObject({
        tracker: forgejo,
        host: "forgejo.example.test:8443",
        scope: "fork/repo",
      });
      expect(
        yield* service.resolveUrl(
          "https://forgejo.example.test:8443/upstream/repo/issues/2",
          projectId,
        ),
      ).toMatchObject({ projectId, scope: "upstream/repo", writable: false });
    }),
  );
});
