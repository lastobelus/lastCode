import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  NO_PROJECT_GROUP_KEY,
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  filterSidebarProjectScopeKeysByEnvironment,
  resolveSidebarProjectScope,
  orderProjectMembersForPicker,
  getSidebarProjectSettingsKey,
  resolveSidebarProjectSettingsKey,
} from "./sidebarProjectGrouping";
import { sortLogicalProjectsForSidebar } from "./components/Sidebar.logic";
import type { Project } from "./types";

const primaryEnvironmentId = EnvironmentId.make("env-primary");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared-repo.git",
  },
};
const defaultGroupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

describe("orderProjectMembersForPicker", () => {
  const members = [
    {
      ...makeProject({ id: ProjectId.make("first") }),
      physicalProjectKey: "first",
      environmentLabel: "First",
    },
    {
      ...makeProject({ id: ProjectId.make("second"), environmentId: remoteEnvironmentId }),
      physicalProjectKey: "second",
      environmentLabel: "Second",
    },
    {
      ...makeProject({ id: ProjectId.make("third") }),
      physicalProjectKey: "third",
      environmentLabel: "Third",
    },
  ];

  it("moves the preferred physical project first and preserves the remaining order", () => {
    const ordered = orderProjectMembersForPicker(members, members[1]!);
    expect(ordered.map((member) => member.id)).toEqual(["second", "first", "third"]);
    expect(members.map((member) => member.id)).toEqual(["first", "second", "third"]);
    expect(ordered[0]).toBe(members[1]);
  });

  it("matches both project and environment and keeps the fallback order", () => {
    expect(orderProjectMembersForPicker(members, members[0]!)).toBe(members);
    expect(
      orderProjectMembersForPicker(members, {
        environmentId: primaryEnvironmentId,
        id: members[1]!.id,
      }),
    ).toBe(members);
  });
});

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.make("project-1"),
    environmentId: primaryEnvironmentId,
    title: "shared-repo",
    workspaceRoot: "/tmp/shared-repo",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("environment grouping", () => {
  it("reuses a grouping index only for the same project snapshot and grouping inputs", () => {
    const projects = [
      makeProject({ repositoryIdentity }),
      makeProject({ repositoryIdentity, environmentId: remoteEnvironmentId }),
    ];
    const input = { projects, settings: defaultGroupingSettings, primaryEnvironmentId };
    const initial = buildPhysicalToLogicalProjectKeyMap(input);
    expect(new Set(initial.values()).size).toBe(1);
    expect(buildPhysicalToLogicalProjectKeyMap({ ...input, settings: { ...input.settings } })).toBe(
      initial,
    );
    const split = buildPhysicalToLogicalProjectKeyMap({
      ...input,
      settings: { ...input.settings, sidebarProjectGroupingMode: "separate" },
    });
    expect(new Set(split.values()).size).toBe(2);
    expect(
      buildPhysicalToLogicalProjectKeyMap({ ...input, projects: projects.slice(0, 1) }).size,
    ).toBe(1);
    const current = buildPhysicalToLogicalProjectKeyMap(input);
    const differentOptions = {
      ...input,
      settings: { ...input.settings, sidebarProjectGroupingOverrides: {} },
    };
    const changed = buildPhysicalToLogicalProjectKeyMap(differentOptions);
    expect(changed).not.toBe(current);
    expect(
      buildPhysicalToLogicalProjectKeyMap({ ...differentOptions, primaryEnvironmentId: null }),
    ).not.toBe(changed);
  });

  it("keeps the project when switching hosts through an empty selection", () => {
    const input = {
      projects: [
        makeProject({ repositoryIdentity }),
        makeProject({ environmentId: remoteEnvironmentId, repositoryIdentity }),
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    };
    const environmentIds = [primaryEnvironmentId, remoteEnvironmentId];
    const groups = buildSidebarProjectSnapshots({
      ...input,
      excludedEnvironmentIds: new Set([remoteEnvironmentId]),
    });
    const keys = [groups[0]!.projectKey];
    const change = { groups, keys, environmentIds, settings: defaultGroupingSettings };
    expect(
      filterSidebarProjectScopeKeysByEnvironment({
        ...change,
        excludedEnvironmentIds: new Set([primaryEnvironmentId]),
      }),
    ).toEqual([]);
    const empty = new Set(environmentIds);
    const saved = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      excludedEnvironmentIds: empty,
    });
    expect(saved).toEqual(keys);
    const hidden = buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: empty });
    const remoteOnly = new Set([primaryEnvironmentId]);
    const restored = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      groups: hidden,
      keys: saved,
      excludedEnvironmentIds: remoteOnly,
    });
    const scope = resolveSidebarProjectScope({
      groups: buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: remoteOnly }),
      keys: restored,
    });
    expect(scope.projectScopeKeys).toEqual(keys);
    expect(scope.scopedProjectKeys).toEqual(new Set(["env-remote:project-1"]));
  });

  it("dedupes stale project rows before logical grouping", () => {
    const staleWithoutRepositoryIdentity = makeProject({
      id: ProjectId.make("project-stale"),
      repositoryIdentity: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const canonical = makeProject({
      id: ProjectId.make("project-canonical"),
      repositoryIdentity,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [staleWithoutRepositoryIdentity, canonical, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.projectKey).toBe(repositoryIdentity.canonicalKey);
    expect(snapshots[0]?.memberProjects.map((project) => project.id)).toEqual([
      canonical.id,
      remote.id,
    ]);
    expect(snapshots[0]?.memberProjectRefs).toEqual([
      {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
      { environmentId: primaryEnvironmentId, projectId: canonical.id },
      { environmentId: remoteEnvironmentId, projectId: remote.id },
    ]);

    const [pickerEntry] = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
    });
    expect(pickerEntry?.isPreferred).toBe(true);
    expect(pickerEntry?.targetProject.id).toBe(canonical.id);
  });

  it("keeps the current environment when available and falls back otherwise", () => {
    const currentPrimary = makeProject({ repositoryIdentity });
    const currentRemote = makeProject({
      id: ProjectId.make("current-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const destinationRepositoryIdentity = {
      canonicalKey: "github.com/example/destination",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/destination.git",
      },
    };
    const destinationPrimary = makeProject({
      id: ProjectId.make("destination-primary"),
      title: "destination",
      workspaceRoot: "/tmp/destination",
      repositoryIdentity: destinationRepositoryIdentity,
    });
    const destinationRemoteIdentity = {
      ...destinationRepositoryIdentity,
      rootPath: "/remote/destination",
    };
    const destinationRemoteSubfolder = makeProject({
      id: ProjectId.make("destination-remote-subfolder"),
      environmentId: remoteEnvironmentId,
      title: "destination-app",
      workspaceRoot: "/remote/destination/app",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const destinationRemote = makeProject({
      id: ProjectId.make("destination-remote"),
      environmentId: remoteEnvironmentId,
      title: "destination",
      workspaceRoot: "/remote/destination",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const fallbackPrimary = makeProject({
      id: ProjectId.make("fallback-primary"),
      title: "fallback",
      workspaceRoot: "/tmp/fallback",
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [
        currentPrimary,
        currentRemote,
        destinationPrimary,
        destinationRemoteSubfolder,
        destinationRemote,
        fallbackPrimary,
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const entries = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: currentRemote.id,
      },
    });
    const destination = entries.find(
      (entry) => entry.group.projectKey === destinationRepositoryIdentity.canonicalKey,
    );
    const fallback = entries.find((entry) => entry.group.displayName === "fallback");

    expect(destination?.targetProject).toMatchObject({
      environmentId: remoteEnvironmentId,
      id: destinationRemote.id,
    });
    expect(fallback?.targetProject).toMatchObject({
      environmentId: primaryEnvironmentId,
      id: fallbackPrimary.id,
    });
  });
});

describe("No project sidebar group", () => {
  const primaryScratch = makeProject({
    id: ProjectId.make("scratch-primary"),
    title: "No project",
    workspaceRoot: "/state/scratch",
  });
  const remoteScratch = makeProject({
    id: ProjectId.make("scratch-remote"),
    environmentId: remoteEnvironmentId,
    title: "No project",
    workspaceRoot: "/remote/state/scratch/",
  });
  const scratchWorkspaceRootsByEnvironmentId = new Map([
    [primaryEnvironmentId, "/state/scratch"],
    [remoteEnvironmentId, "/remote/state/scratch"],
  ]);
  const groupingInput = {
    projects: [remoteScratch, primaryScratch],
    settings: defaultGroupingSettings,
    primaryEnvironmentId,
    scratchWorkspaceRootsByEnvironmentId,
  };
  const resolveEnvironmentLabel = (environmentId: EnvironmentId) =>
    environmentId === primaryEnvironmentId ? "Primary" : "Remote";

  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps one scratch group with every physical target in %s mode",
    (sidebarProjectGroupingMode) => {
      const input = {
        ...groupingInput,
        settings: {
          sidebarProjectGroupingMode,
          sidebarProjectGroupingOverrides: {
            [derivePhysicalProjectKey(primaryScratch)]: "separate" as const,
          },
        },
      };
      const groups = buildSidebarProjectSnapshots({ ...input, resolveEnvironmentLabel });
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({
        projectKey: NO_PROJECT_GROUP_KEY,
        displayName: "No project",
        environmentId: primaryEnvironmentId,
        id: primaryScratch.id,
        environmentPresence: "mixed",
      });
      expect(groups[0]?.memberProjectRefs).toEqual([
        { environmentId: remoteEnvironmentId, projectId: remoteScratch.id },
        { environmentId: primaryEnvironmentId, projectId: primaryScratch.id },
      ]);
      expect(groups[0]?.memberProjects.map((member) => member.id)).toEqual([
        remoteScratch.id,
        primaryScratch.id,
      ]);

      const keyMap = buildPhysicalToLogicalProjectKeyMap(input);
      expect(keyMap.get(derivePhysicalProjectKey(primaryScratch))).toBe(NO_PROJECT_GROUP_KEY);
      expect(keyMap.get(derivePhysicalProjectKey(remoteScratch))).toBe(NO_PROJECT_GROUP_KEY);
      // Sidebar grouping does not change the environment-local keys used by drafts.
      expect(deriveLogicalProjectKeyFromSettings(primaryScratch, input.settings)).not.toBe(
        deriveLogicalProjectKeyFromSettings(remoteScratch, input.settings),
      );
    },
  );

  it("preserves upstream filter and settings identities alongside the legacy row", () => {
    const projects = groupingInput.projects.map((project) =>
      makeProject({ ...project, isScratch: true }),
    );
    const input = { ...groupingInput, projects, resolveEnvironmentLabel };
    const legacyGroups = buildSidebarProjectSnapshots(input);
    const filters = buildSidebarProjectSnapshots({ ...input, groupScratchProjects: true });
    const settingsGroups = buildSidebarProjectSnapshots({ ...input, groupScratchProjects: false });

    expect(legacyGroups.map((group) => group.projectKey)).toEqual([NO_PROJECT_GROUP_KEY]);
    expect(filters).toHaveLength(1);
    expect(filters[0]?.projectKey).toBe(
      deriveLogicalProjectKeyFromSettings(projects[0]!, defaultGroupingSettings, {
        groupScratchProjects: true,
      }),
    );
    expect(settingsGroups.map((group) => group.projectKey)).toEqual(
      projects.map(derivePhysicalProjectKey),
    );
    const settingsKeys = buildPhysicalToLogicalProjectKeyMap({
      ...input,
      groupScratchProjects: false,
    });
    for (const project of projects) {
      expect(settingsKeys.get(derivePhysicalProjectKey(project))).toBe(
        derivePhysicalProjectKey(project),
      );
      expect(
        getSidebarProjectSettingsKey(filters[0]!, defaultGroupingSettings, projects, {
          environmentId: project.environmentId,
          projectId: project.id,
        }),
      ).toBe(derivePhysicalProjectKey(project));
    }
  });

  it("retains identified scratch projects in the legacy row before root config is available", () => {
    const projects = groupingInput.projects.map((project) =>
      makeProject({ ...project, isScratch: true }),
    );
    const groups = buildSidebarProjectSnapshots({
      ...groupingInput,
      projects,
      scratchWorkspaceRootsByEnvironmentId: new Map(),
      resolveEnvironmentLabel,
    });
    expect(groups.map((group) => group.projectKey)).toEqual([NO_PROJECT_GROUP_KEY]);
    expect(groups[0]?.memberProjectRefs).toEqual(
      projects.map((project) => ({ environmentId: project.environmentId, projectId: project.id })),
    );
  });

  it("retains an empty scratch group for every project sort order", () => {
    const groups = buildSidebarProjectSnapshots({ ...groupingInput, resolveEnvironmentLabel });
    for (const order of ["updated_at", "created_at", "manual"] as const) {
      expect(
        sortLogicalProjectsForSidebar(groups, [], order).map((group) => group.projectKey),
      ).toEqual([NO_PROJECT_GROUP_KEY]);
    }
  });

  it("keeps the same group key when only one environment has scratch projects", () => {
    for (const project of [primaryScratch, remoteScratch]) {
      const groups = buildSidebarProjectSnapshots({
        ...groupingInput,
        projects: [project],
        resolveEnvironmentLabel,
      });
      expect(groups).toHaveLength(1);
      expect(groups[0]?.projectKey).toBe(NO_PROJECT_GROUP_KEY);
      expect(groups[0]?.memberProjectRefs).toEqual([
        { environmentId: project.environmentId, projectId: project.id },
      ]);
    }
  });

  it("recognizes scratch by the environment's advertised root instead of its title", () => {
    const renamedScratch = { ...primaryScratch, title: "Personal work" };
    const ordinary = makeProject({
      id: ProjectId.make("ordinary-no-project"),
      title: "No project",
      workspaceRoot: "/workspace/ordinary",
    });
    const groups = buildSidebarProjectSnapshots({
      ...groupingInput,
      projects: [renamedScratch, ordinary],
      resolveEnvironmentLabel,
    });
    expect(groups).toHaveLength(2);
    expect(groups[0]?.projectKey).toBe(NO_PROJECT_GROUP_KEY);
    expect(groups[0]?.displayName).toBe("No project");
    expect(groups[1]?.projectKey).toBe(derivePhysicalProjectKey(ordinary));
  });

  it("preserves stale scratch aliases and the chosen machine when resolving a project", () => {
    const staleScratch = {
      ...remoteScratch,
      id: ProjectId.make("scratch-remote-stale"),
      updatedAt: "2025-12-31T00:00:00.000Z",
    };
    const groups = buildSidebarProjectSnapshots({
      ...groupingInput,
      projects: [staleScratch, ...groupingInput.projects],
      resolveEnvironmentLabel,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.memberProjects.map((member) => member.id)).toEqual([
      remoteScratch.id,
      primaryScratch.id,
    ]);
    expect(groups[0]?.memberProjectRefs.map((ref) => ref.projectId)).toEqual([
      staleScratch.id,
      remoteScratch.id,
      primaryScratch.id,
    ]);
    const [entry] = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: staleScratch.id,
      },
    });
    expect(entry?.targetProject.environmentId).toBe(remoteEnvironmentId);
    expect(entry?.targetProject.id).toBe(remoteScratch.id);
  });

  it("opens scratch settings for the selected machine, including retained project aliases", () => {
    const staleScratch = {
      ...remoteScratch,
      id: ProjectId.make("scratch-remote-stale"),
      updatedAt: "2025-12-31T00:00:00.000Z",
    };
    const [group] = buildSidebarProjectSnapshots({
      ...groupingInput,
      projects: [staleScratch, ...groupingInput.projects],
      resolveEnvironmentLabel,
    });
    expect(group?.environmentId).toBe(primaryEnvironmentId);
    for (const targetProject of [primaryScratch, remoteScratch, staleScratch]) {
      const key = resolveSidebarProjectSettingsKey({
        sidebarProjectKey: group!.projectKey,
        targetProject,
        settings: defaultGroupingSettings,
      });
      expect(key).toBe(derivePhysicalProjectKey(targetProject));
      expect(key).not.toBe(NO_PROJECT_GROUP_KEY);
    }
  });

  it("keeps repository settings scoped to the existing logical group", () => {
    const targetProject = makeProject({ repositoryIdentity });
    expect(
      resolveSidebarProjectSettingsKey({
        sidebarProjectKey: repositoryIdentity.canonicalKey,
        targetProject,
        settings: {
          sidebarProjectGroupingMode: "separate",
          sidebarProjectGroupingOverrides: {},
        },
      }),
    ).toBe(repositoryIdentity.canonicalKey);
  });

  it("keeps the consolidated group at its first physical project's manual position", () => {
    const before = makeProject({
      id: ProjectId.make("before"),
      workspaceRoot: "/workspace/before",
    });
    const after = makeProject({ id: ProjectId.make("after"), workspaceRoot: "/workspace/after" });
    const groups = buildSidebarProjectSnapshots({
      ...groupingInput,
      projects: [before, remoteScratch, after, primaryScratch],
      resolveEnvironmentLabel,
    });
    expect(groups.map((group) => group.projectKey)).toEqual([
      derivePhysicalProjectKey(before),
      NO_PROJECT_GROUP_KEY,
      derivePhysicalProjectKey(after),
    ]);
  });
});
