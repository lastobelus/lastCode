import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroup,
} from "@t3tools/client-runtime/state/project-grouping";
import { selectProjectWithProvider } from "@t3tools/client-runtime/state/new-thread-project";
import { msg, mSource, type Msg } from "gt-react";
import type { MessageResolver } from "./i18n/messages";
import type { Project } from "./types";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string | Msg> = {
  repository: msg({ context: "sidebar project grouping mode" })`Group by repository`,
  repository_path: msg({ context: "sidebar project grouping mode" })`Group by repository path`,
  separate: msg({ context: "sidebar project grouping mode" })`Keep separate`,
};

export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
): Record<string, SidebarProjectGroupingMode> {
  const next = { ...overrides };
  if (selection === "inherit") delete next[overrideKey];
  else next[overrideKey] = selection;
  return next;
}

export type EnvironmentPresence = "local-only" | "remote-only" | "mixed";
export const NO_PROJECT_GROUP_KEY = "builtin:no-project";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
  environmentLabel: string | null;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  displayName: string;
  groupedProjectCount: number;
  environmentPresence: EnvironmentPresence;
  allRemoteMembersAreDesktopLocal: boolean;
  allRemoteMembersAreWsl: boolean;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  remoteEnvironmentLabels: readonly string[];
  pinned: boolean;
  archived: boolean;
}

export function projectGroupsSpanEnvironments(
  groups: ReadonlyArray<Pick<SidebarProjectSnapshot, "memberProjects">>,
): boolean {
  const environmentIds = new Set<EnvironmentId>();
  for (const group of groups) {
    for (const member of group.memberProjects) {
      environmentIds.add(member.environmentId);
      if (environmentIds.size > 1) return true;
    }
  }
  return false;
}

export interface SidebarProjectPickerEntry {
  group: SidebarProjectSnapshot;
  targetProject: SidebarProjectGroupMember;
  isPreferred: boolean;
}

export function getSidebarProjectSettingsKey(
  group: SidebarProjectSnapshot,
  settings: ProjectGroupingSettings,
  projects: ReadonlyArray<Project>,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch) return group.projectKey;
  const project =
    group.memberProjects.find(
      (member) =>
        member.environmentId === projectRef?.environmentId && member.id === projectRef.projectId,
    ) ??
    group.memberProjects.find((member) => member.environmentId === projectRef?.environmentId) ??
    group;
  return (
    buildPhysicalToLogicalProjectKeyMap({ projects, settings, primaryEnvironmentId: null }).get(
      derivePhysicalProjectKey(project),
    ) ?? group.projectKey
  );
}

export function resolveSidebarProjectScopeKey(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly key: string | null;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string | null {
  if (input.key === null) return null;
  const group =
    input.groups.find((candidate) => candidate.projectKey === input.key) ??
    input.groups.find(
      (candidate) =>
        candidate.isScratch &&
        resolveScratchProjectScopeKey(input.key, candidate.memberProjects, input.settings) ===
          candidate.projectKey,
    );
  return group?.projectKey ?? (input.canClearMissingScope ? null : input.key);
}

export function resolveSidebarProjectScopeKeys(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string[] {
  return [
    ...new Set(input.keys.flatMap((key) => resolveSidebarProjectScopeKey({ ...input, key }) ?? [])),
  ];
}

export function filterSidebarProjectScopeKeysByEnvironment(input: {
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environmentIds: readonly EnvironmentId[];
  readonly keys: readonly string[];
  readonly settings: ProjectGroupingSettings;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
}): readonly string[] {
  if (input.environmentIds.every((id) => input.excludedEnvironmentIds.has(id))) return input.keys;
  // Only an explicit deselection drops a project. Already hidden and unloaded groups keep their keys.
  const hidden = new Set(
    input.groups
      .filter((group) =>
        group.memberProjectRefs.every((ref) => input.excludedEnvironmentIds.has(ref.environmentId)),
      )
      .map((group) => group.projectKey),
  );
  return input.keys.filter(
    (key) => !hidden.has(resolveSidebarProjectScopeKey({ ...input, key }) ?? key),
  );
}

export function resolveSidebarProjectScope(
  input: Parameters<typeof resolveSidebarProjectScopeKeys>[0],
) {
  const projectScopeKeys = resolveSidebarProjectScopeKeys(input).filter(
    (key) => !input.groups.some((group) => group.projectKey === key && group.archived),
  );
  const projectGroups =
    projectScopeKeys.length === 0
      ? []
      : pickableProjectGroups(input.groups).filter((group) =>
          projectScopeKeys.includes(group.projectKey),
        );
  const scopedProjectKeys =
    projectGroups.length === 0
      ? null
      : new Set(
          projectGroups.flatMap((group) =>
            group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
          ),
        );
  return { projectScopeKeys, projectGroups, scopedProjectKeys };
}

// Browser history, thread menus and pull-request actions can all ask for the same
// grouping. Keep only the latest settings per immutable project snapshot.
const projectKeyMaps = new WeakMap<
  ReadonlyArray<Project>,
  ProjectGroupingSettings & {
    readonly primaryEnvironmentId: EnvironmentId | null;
    readonly groupScratchProjects: boolean | undefined;
    readonly scratchWorkspaceRootsByEnvironmentId: ReadonlyMap<EnvironmentId, string> | undefined;
    readonly mapping: ReadonlyMap<string, string>;
  }
>();

export function resolveSidebarProjectSettingsKey(input: {
  sidebarProjectKey: string;
  targetProject: Project;
  settings: ProjectGroupingSettings;
}): string {
  return input.sidebarProjectKey === NO_PROJECT_GROUP_KEY
    ? deriveLogicalProjectKeyFromSettings(input.targetProject, input.settings)
    : input.sidebarProjectKey;
}

interface SidebarProjectGroupingInput {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
  primaryEnvironmentId: EnvironmentId | null;
  groupScratchProjects?: boolean;
  scratchWorkspaceRootsByEnvironmentId?: ReadonlyMap<EnvironmentId, string>;
}

function buildSidebarProjectGroups(
  input: SidebarProjectGroupingInput,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ProjectGroup<Project>> {
  // The LastCode sidebar supplies roots to build its persistent "No project" row.
  // An explicit scratch-grouping choice still controls filter/settings callers.
  if (
    input.groupScratchProjects !== undefined ||
    input.scratchWorkspaceRootsByEnvironmentId === undefined
  ) {
    return buildProjectGroups(
      {
        projects: input.projects,
        settings: input.settings,
        preferredEnvironmentId: input.primaryEnvironmentId,
        groupScratchProjects: input.groupScratchProjects ?? false,
      },
      resolve,
    );
  }

  const scratchProjects: Project[] = [];
  const ordinaryProjects: Project[] = [];
  const projectOrder = new Map<string, number>();
  for (const [index, project] of input.projects.entries()) {
    const physicalKey = derivePhysicalProjectKey(project);
    if (!projectOrder.has(physicalKey)) projectOrder.set(physicalKey, index);
    const scratchRoot = input.scratchWorkspaceRootsByEnvironmentId?.get(project.environmentId);
    (project.isScratch || isScratchProject(project, scratchRoot)
      ? scratchProjects
      : ordinaryProjects
    ).push(project);
  }
  const grouping = {
    settings: input.settings,
    preferredEnvironmentId: input.primaryEnvironmentId,
  };
  const groups = buildProjectGroups({ ...grouping, projects: ordinaryProjects }, resolve);
  if (scratchProjects.length === 0) return groups;

  // Only the sidebar shares this group. Physical project refs and draft keys
  // stay environment-local, so creating or opening a thread keeps its machine.
  const scratchGroups = buildProjectGroups({ ...grouping, projects: scratchProjects }, resolve);
  const members = scratchGroups.flatMap((group) => group.members);
  const representative =
    members.find((member) => member.project.environmentId === input.primaryEnvironmentId)
      ?.project ?? members[0]!.project;
  const noProjectGroup: ProjectGroup<Project> = {
    key: NO_PROJECT_GROUP_KEY,
    label: resolve(msg("No project")),
    representative,
    members,
    memberProjectRefs: scratchGroups.flatMap((group) => group.memberProjectRefs),
    pinned: members.some((member) => member.project.pinnedAt != null),
    archived: members.every((member) => member.project.archivedAt != null),
  };
  const scratchOrder = projectOrder.get(derivePhysicalProjectKey(scratchProjects[0]!))!;
  const insertionIndex = groups.findIndex(
    (group) => projectOrder.get(group.members[0]!.physicalProjectKey)! > scratchOrder,
  );
  const index = insertionIndex === -1 ? groups.length : insertionIndex;
  return [...groups.slice(0, index), noProjectGroup, ...groups.slice(index)];
}

export function buildPhysicalToLogicalProjectKeyMap(
  input: SidebarProjectGroupingInput,
): ReadonlyMap<string, string> {
  const cached = projectKeyMaps.get(input.projects);
  if (
    cached &&
    cached.primaryEnvironmentId === input.primaryEnvironmentId &&
    cached.sidebarProjectGroupingMode === input.settings.sidebarProjectGroupingMode &&
    cached.sidebarProjectGroupingOverrides === input.settings.sidebarProjectGroupingOverrides &&
    cached.groupScratchProjects === input.groupScratchProjects &&
    cached.scratchWorkspaceRootsByEnvironmentId === input.scratchWorkspaceRootsByEnvironmentId
  ) {
    return cached.mapping;
  }
  const mapping = new Map<string, string>();
  const groups = buildSidebarProjectGroups(input);
  for (const group of groups) {
    for (const member of group.members) {
      mapping.set(member.physicalProjectKey, group.key);
    }
  }
  projectKeyMaps.set(input.projects, {
    sidebarProjectGroupingMode: input.settings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: input.settings.sidebarProjectGroupingOverrides,
    primaryEnvironmentId: input.primaryEnvironmentId,
    groupScratchProjects: input.groupScratchProjects,
    scratchWorkspaceRootsByEnvironmentId: input.scratchWorkspaceRootsByEnvironmentId,
    mapping,
  });
  return mapping;
}

export function buildSidebarProjectSnapshots(
  input: SidebarProjectGroupingInput & {
    excludedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
    resolveMessage?: MessageResolver;
    // Returns true when an env id maps to a desktop-local saved-env
    // record. Defaults to "false for every
    // env" so callers that don't care about the distinction get the
    // legacy behavior.
    isDesktopLocalEnvironment?: (environmentId: EnvironmentId) => boolean;
    isWslEnvironment?: (environmentId: EnvironmentId) => boolean;
  },
  resolve: MessageResolver = input.resolveMessage ?? mSource,
): SidebarProjectSnapshot[] {
  const excluded = input.excludedEnvironmentIds;
  const groups = buildSidebarProjectGroups(
    excluded?.size
      ? {
          ...input,
          projects: input.projects.filter((project) => !excluded.has(project.environmentId)),
        }
      : input,
    resolve,
  );
  return groups.map((group): SidebarProjectSnapshot => {
    const members = group.members.map(
      ({ physicalProjectKey, project }): SidebarProjectGroupMember => ({
        ...project,
        physicalProjectKey,
        environmentLabel: input.resolveEnvironmentLabel(project.environmentId),
      }),
    );
    const representative =
      members.find(
        (member) =>
          member.environmentId === group.representative.environmentId &&
          member.id === group.representative.id,
      ) ?? members[0]!;

    const hasLocal =
      input.primaryEnvironmentId !== null &&
      members.some((member) => member.environmentId === input.primaryEnvironmentId);
    const hasRemote =
      input.primaryEnvironmentId !== null
        ? members.some((member) => member.environmentId !== input.primaryEnvironmentId)
        : false;
    const remoteMembers = members.filter(
      (member) =>
        input.primaryEnvironmentId !== null && member.environmentId !== input.primaryEnvironmentId,
    );
    const remoteEnvironmentLabels = remoteMembers
      .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
      .filter((label, index, labels) => labels.indexOf(label) === index);
    const isDesktopLocal = input.isDesktopLocalEnvironment ?? (() => false);
    const isWsl = input.isWslEnvironment ?? (() => false);
    const allRemoteMembersAreDesktopLocal =
      remoteMembers.length > 0 &&
      remoteMembers.every((member) => isDesktopLocal(member.environmentId));
    const allRemoteMembersAreWsl =
      remoteMembers.length > 0 && remoteMembers.every((member) => isWsl(member.environmentId));

    return {
      ...representative,
      projectKey: group.key,
      displayName: group.label,
      groupedProjectCount: members.length,
      environmentPresence:
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
      allRemoteMembersAreDesktopLocal,
      allRemoteMembersAreWsl,
      memberProjects: members,
      memberProjectRefs: group.memberProjectRefs,
      remoteEnvironmentLabels,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

/** Puts the selected physical project first without changing shared group ordering. */
export function orderProjectMembersForPicker(
  members: readonly SidebarProjectGroupMember[],
  targetProject: Pick<Project, "environmentId" | "id">,
) {
  const preferredIndex = members.findIndex(
    (member) =>
      member.environmentId === targetProject.environmentId && member.id === targetProject.id,
  );
  if (preferredIndex <= 0) return members;
  return [
    members[preferredIndex]!,
    ...members.slice(0, preferredIndex),
    ...members.slice(preferredIndex + 1),
  ];
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
  /** Moves an entry off a machine that has no provider when another of its machines has one. */
  hasReadyProvider?: (project: SidebarProjectGroupMember) => boolean | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;
  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(isPickableProjectMember);
    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId,
        )
      : false;
    const preferredProject = preferredProjectRef
      ? (members.find(
          (project) =>
            project.environmentId === preferredProjectRef.environmentId &&
            project.id === preferredProjectRef.projectId,
        ) ??
        selectGroupDefaultProject(
          members.filter((project) => project.environmentId === preferredProjectRef.environmentId),
        ))
      : null;
    const defaultProject =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];
    if (!defaultProject) return [];
    const targetProject = input.hasReadyProvider
      ? selectProjectWithProvider(defaultProject, members, input.hasReadyProvider)
      : defaultProject;

    return [{ group, targetProject, isPreferred }];
  });
  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);
  if (!preferred) return entries;
  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}
