import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { fileBasename } from "@t3tools/shared/path";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { type ThreadSearchShell, threadSearchSubject } from "./state/threadSearch.ts";
import { mSource, msg, type M } from "gt-i18n";
import { rankThreadMentions } from "@t3tools/shared/lastcodeThreadMentionSearch";

const COMPOSER_THREAD_RESULT_LIMIT = 5;

export type ComposerProjectCandidate = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot" | "archivedAt" | "isScratch"
>;

export function matchComposerProjectItems(input: {
  projects: ReadonlyArray<ComposerProjectCandidate>;
  environmentId: EnvironmentId;
  query: string;
}) {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const exact: ComposerProjectCandidate[] = [];
  const partial: ComposerProjectCandidate[] = [];
  for (const project of input.projects) {
    if (project.environmentId !== input.environmentId || project.archivedAt || project.isScratch)
      continue;
    const title = foldSearchQuery(project.title);
    // Match the project's own folder; its parent folders are shared with every other project.
    const folder = foldSearchQuery(fileBasename(project.workspaceRoot));
    if (title === query || folder === query) exact.push(project);
    else if (title.includes(query) || folder.includes(query)) partial.push(project);
  }
  return exact
    .concat(partial)
    .slice(0, 5)
    .map((project) => ({
      id: `project:${project.environmentId}:${project.id}`,
      type: "path" as const,
      path: project.workspaceRoot,
      label: project.title,
      description: project.workspaceRoot,
    }));
}

export type ComposerThreadCandidate = ThreadSearchShell &
  Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> &
  Partial<Pick<EnvironmentThreadShell, "delegatedFrom" | "handoff">> & {
    readonly projectTitle?: string;
  };

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
}

/**
 * Threads to reference from the composer, including archived and subagent threads on
 * authorized environments. Side chats are only offered from their parent thread.
 */
export function matchComposerThreadItems(
  input: {
    shells: ReadonlyArray<ComposerThreadCandidate>;
    environmentId: EnvironmentId;
    /** All connected, read-authorized environments, including the current one. */
    allowedEnvironmentIds: ReadonlySet<EnvironmentId>;
    /** Names for disambiguating results across environments. */
    environmentLabels?: ReadonlyMap<EnvironmentId, string>;
    /** Current scoped thread, if any. */
    excludeThread: ScopedThreadRef | null;
    /** Lightweight server candidates for archived/subagent/omitted shells. */
    candidates?: ReadonlyArray<ComposerThreadCandidate>;
    query: string;
  },
  resolve: M = mSource,
): ComposerThreadItem[] {
  // Closing an unused side chat deletes it, so only used side chats of the current thread qualify.
  const isOwnUsedSideChat = (shell: ComposerThreadCandidate) =>
    shell.lineage.sideChat === true &&
    shell.environmentId === input.excludeThread?.environmentId &&
    shell.lineage.parentThreadId === input.excludeThread?.threadId &&
    shell.latestUserMessageAt !== null &&
    shell.archivedAt === null;
  const byKey = new Map<string, ComposerThreadCandidate>();
  for (const shell of input.shells) {
    byKey.set(JSON.stringify([shell.environmentId, shell.id]), shell);
  }
  for (const shell of input.candidates ?? []) {
    const key = JSON.stringify([shell.environmentId, shell.id]);
    const loaded = byKey.get(key);
    // Keep local handoff and delegation metadata when the server returns a lightweight match.
    byKey.set(key, loaded === undefined ? shell : { ...loaded, ...shell });
  }
  const candidates = [...byKey.values()].filter((shell) => {
    const isAllowed = input.allowedEnvironmentIds.has(shell.environmentId);
    const excluded = input.excludeThread
      ? input.excludeThread.environmentId === shell.environmentId &&
        input.excludeThread.threadId === shell.id
      : false;
    return (
      isAllowed &&
      !excluded &&
      shell.handoff?.state !== "departed" &&
      shell.delegatedFrom == null &&
      (shell.lineage.sideChat !== true || isOwnUsedSideChat(shell))
    );
  });
  return rankThreadMentions(input.query, candidates, (shell) =>
    threadSearchSubject(
      shell,
      shell.projectTitle,
      input.environmentLabels?.get(shell.environmentId),
    ),
  )
    .slice(0, COMPOSER_THREAD_RESULT_LIMIT)
    .map((shell) => {
      const environment =
        shell.environmentId === input.environmentId
          ? undefined
          : input.environmentLabels?.get(shell.environmentId);
      return {
        id: `thread:${shell.environmentId}:${shell.id}`,
        type: "thread",
        thread: { environmentId: shell.environmentId, threadId: shell.id },
        label: shell.title,
        description: isOwnUsedSideChat(shell)
          ? resolve(msg("Side chat"))
          : [shell.projectTitle, environment].filter(Boolean).join(" · ") ||
            resolve(msg({ context: "noun, search result type" })`Thread`),
      };
    });
}

export interface ComposerEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

export interface ComposerEnvironmentItem {
  readonly id: string;
  readonly type: "environment";
  readonly environmentId: EnvironmentId;
  readonly machine: EnvironmentMachineKind;
  readonly label: string;
  readonly description: string;
}

/**
 * The machines the `@` picker offers, so the agent can link or work there: the client's paired
 * machines and those the composer's environment links to. The composer's own environment is
 * left out. Like threads, they need a query: bare `@` stays a file picker.
 */
export function matchComposerEnvironmentItems(
  input: {
    environments: ReadonlyArray<ComposerEnvironmentCandidate>;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    environmentId: EnvironmentId;
    query: string;
  },
  resolve: M = mSource,
): ComposerEnvironmentItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const paired = new Set(input.environments.map((environment) => environment.environmentId));
  const linkedOnly = Array.from(input.linkedEnvironments, ([environmentId, label]) => ({
    environmentId,
    label,
    machine: "server" as const,
  })).filter((environment) => !paired.has(environment.environmentId));
  return [...input.environments, ...linkedOnly]
    .filter(
      (environment) =>
        environment.environmentId !== input.environmentId &&
        foldSearchQuery(environment.label).includes(query),
    )
    .map((environment) => ({
      id: `environment:${environment.environmentId}`,
      type: "environment",
      environmentId: environment.environmentId,
      machine: environment.machine,
      label: environment.label,
      description: resolve(msg({ context: "noun, search result type" })`Machine`),
    }));
}
