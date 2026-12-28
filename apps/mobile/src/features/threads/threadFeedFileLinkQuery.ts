import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { readEnvironmentScope } from "../../state/session";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { WORKSPACE_BASENAME_LOOKUP_LIMIT } from "@t3tools/shared/workspaceBasenameLookup";
import {
  agentDelegateWorktrees,
  agentGitDirectories,
  agentWorkingDirectories,
  workspaceLinkLookupQuery,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads";
import { resolveWorkspaceRelativeFilePath } from "../files/filePath";
import { resolveThreadFeedFileLink } from "./threadFeedFileLinkResolution";
import { type MarkdownLinkReply } from "./threadFeedMarkdownTypes";

type FileLinkThread = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot?: string | null;
};

export function findThreadFeedFileLink(
  thread: FileLinkThread,
  linkPath: string,
  path: string,
  signal: AbortSignal,
  reply: MarkdownLinkReply | undefined,
) {
  const { environmentId, threadId, workspaceRoot } = thread;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const relativePath = resolveWorkspaceRelativeFilePath(workspaceRoot, path) ?? path;
  const queryOptions = { signal, reportFailure: false, reportDefect: false };

  const visibleItems = () =>
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection
      .visibleTurnItems ?? [];
  let visited: ReadonlyArray<string> = [];
  return resolveThreadFeedFileLink({
    workspaceRoot,
    linkPath,
    path,
    signal,
    hasReadScope: () => readEnvironmentScope(environmentId, AuthFilesystemReadScope),
    lookup: {
      searchRoot: async (root) => {
        const result = await executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.searchEntries({
            environmentId,
            input: {
              cwd: root,
              query: workspaceLinkLookupQuery(relativePath, root) ?? relativePath,
              kind: "file",
              limit: WORKSPACE_BASENAME_LOOKUP_LIMIT,
            },
          }),
          queryOptions,
        );
        return { root, entries: result._tag === "Success" ? result.value.entries : [] };
      },
      metadataOf: async (target) => {
        const result = await executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.fileMetadata({ environmentId, input: { path: target } }),
          queryOptions,
        );
        return result._tag === "Success" ? result.value : undefined;
      },
      otherProjectRoots: () => {
        const threadProjectId = appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(threadRef),
        )?.projectId;
        return appAtomRegistry
          .get(environmentProjects.projectsAtom)
          .filter((project) => project.environmentId === environmentId)
          .filter(
            (project) => project.id !== threadProjectId && project.workspaceRoot !== workspaceRoot,
          )
          .map((project) => project.workspaceRoot);
      },
      agentRoots: () => {
        if (reply === undefined || !workspaceRoot || signal.aborted) return [];
        visited = agentWorkingDirectories(visibleItems(), reply, workspaceRoot).filter(
          (root) => root !== workspaceRoot,
        );
        return visited;
      },
      delegateRoots: async () => {
        if (reply === undefined || !workspaceRoot || signal.aborted) return [];
        const items = visibleItems();
        const threads = await threadFamilies.readWithFamily(
          appAtomRegistry,
          environmentId,
          reply.sourceThreadId,
          () => appAtomRegistry.get(environmentThreadShells.environmentThreadsAtom(environmentId)),
          5_000,
          signal,
        );
        return signal.aborted
          ? []
          : agentDelegateWorktrees(items, reply, [workspaceRoot, ...visited], threads);
      },
      gitRoots: () =>
        reply === undefined || !workspaceRoot || signal.aborted
          ? []
          : agentGitDirectories(visibleItems(), reply, workspaceRoot, [workspaceRoot, ...visited]),
    },
  });
}
