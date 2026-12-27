import { needsWorkspaceBasenameLookup } from "@t3tools/shared/workspaceBasenameLookup";
import {
  findAgentReplyFile,
  type AgentDirectoryGroup,
  pickCaseInsensitiveLinkMatch,
  pickProjectLinkMatch,
  pickWorkspaceLinkMatch,
  workspaceLinkLookupQuery,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import {
  isAbsolutePath,
  resolveWorkspaceFilePath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { fileChipClipboardPath } from "./fileChipMenu";
import { type FileChipTarget } from "./fileChipMenu";

type SearchRoot = Parameters<typeof findAgentReplyFile>[3];
type FileLookup = {
  readonly searchRoot: SearchRoot;
  /** Undefined means the query failed. Null means the path does not exist. */
  readonly metadataOf: (path: string) => Promise<{ readonly kind: string } | null | undefined>;
  readonly otherProjectRoots: () => ReadonlyArray<string>;
  readonly agentRoots: AgentDirectoryGroup;
  readonly delegateRoots?: AgentDirectoryGroup;
  readonly gitRoots?: AgentDirectoryGroup;
};

type LookupInput = {
  readonly workspaceRoot: string | null | undefined;
  readonly linkPath: string;
  readonly path: string;
  readonly signal: AbortSignal;
  readonly hasReadScope: () => boolean;
  readonly lookup: FileLookup;
};

export async function resolveThreadFeedFileLink(input: LookupInput): Promise<string> {
  const { workspaceRoot, path, linkPath, signal, lookup } = input;
  const relativePath = resolveWorkspaceRelativeFilePath(workspaceRoot, path);
  const fallback = relativePath ?? path;
  if (!workspaceRoot || !relativePath) return fallback;
  // An explicit ./ path can resolve inside an agent checkout, but is never searched by basename.
  const exactPath = linkPath.replace(/^(?:\.[\\/]+)+/, "");
  if (/[\\/]$/.test(linkPath) || workspaceLinkLookupQuery(exactPath, workspaceRoot) === null)
    return fallback;
  if (!input.hasReadScope()) return fallback;

  try {
    return await lookupRelativePath(
      relativePath,
      workspaceRoot,
      signal,
      lookup,
      exactPath !== linkPath,
    );
  } catch {
    return relativePath;
  }
}

async function lookupRelativePath(
  relativePath: string,
  workspaceRoot: string,
  signal: AbortSignal,
  lookup: FileLookup,
  literalOnly: boolean,
): Promise<string> {
  const originalPath = resolveWorkspaceFilePath(workspaceRoot, relativePath);
  const agentGroups = [lookup.agentRoots, ...(lookup.delegateRoots ? [lookup.delegateRoots] : [])];
  const gitGroups = lookup.gitRoots ? [lookup.gitRoots] : [];
  if (literalOnly) {
    if ((await lookup.metadataOf(originalPath)) !== null || signal.aborted) return relativePath;
    const found = await lookupAgentPaths(relativePath, [...agentGroups, ...gitGroups], signal, {
      ...lookup,
      searchRoot: async (root) => ({ root, entries: [] }),
    });
    return signal.aborted ? relativePath : (found ?? relativePath);
  }
  const own = await lookup.searchRoot(workspaceRoot);
  const workspaceMatch = pickWorkspaceLinkMatch(relativePath, workspaceRoot, own.entries);
  const otherRoots = workspaceMatch === null ? lookup.otherProjectRoots() : [];
  const searches =
    otherRoots.length > 0 ? await Promise.all(otherRoots.map(lookup.searchRoot)) : [];
  let match =
    workspaceMatch ??
    (searches.length > 0 ? pickProjectLinkMatch(relativePath, [own, ...searches]) : null);

  if (signal.aborted || match === relativePath) return relativePath;
  const original = await lookup.metadataOf(originalPath);
  if (match === null && original === null && !signal.aborted) {
    const agentPath = await lookupAgentPaths(relativePath, agentGroups, signal, lookup);
    if (signal.aborted) return relativePath;
    if (agentPath !== null) return agentPath;
    const workspacePath = pickCaseInsensitiveLinkMatch(relativePath, own, searches);
    if (workspacePath !== null) return workspacePath;
    // A folder Git only ran in never replaces a workspace match under another case.
    const gitPath = await lookupAgentPaths(relativePath, gitGroups, signal, lookup);
    return signal.aborted ? relativePath : (gitPath ?? relativePath);
  }
  if (match === null || signal.aborted || original === undefined) return relativePath;
  // Another project's file never replaces a thread-local file the search missed.
  const localBasename = workspaceMatch !== null && needsWorkspaceBasenameLookup(relativePath);
  const canReplace = localBasename ? original?.kind !== "directory" : original === null;
  return canReplace ? match : relativePath;
}

async function lookupAgentPaths(
  relativePath: string,
  groups: ReadonlyArray<AgentDirectoryGroup>,
  signal: AbortSignal,
  lookup: FileLookup,
) {
  const literalFile = async (roots: ReadonlyArray<string>) => {
    if (signal.aborted) return null;
    const paths = roots.map((root) => resolveWorkspaceFilePath(root, relativePath));
    const found = await Promise.all(paths.map(lookup.metadataOf));
    if (signal.aborted) return null;
    return paths[found.findIndex((entry) => entry?.kind === "file")] ?? null;
  };
  return findAgentReplyFile(relativePath, groups, literalFile, lookup.searchRoot);
}

export function resolvedFileChipClipboardPath(
  target: FileChipTarget,
  workspaceRoot: string | null | undefined,
  found: string,
  action: "copy-full-path" | "copy-relative-path",
) {
  const fullPath =
    workspaceRoot && !isAbsolutePath(found)
      ? resolveWorkspaceFilePath(workspaceRoot, found)
      : found;
  return fileChipClipboardPath(
    {
      ...target,
      ...(target.fullPath ? { fullPath } : {}),
      ...(target.relativePath
        ? {
            relativePath:
              resolveWorkspaceRelativeFilePath(workspaceRoot, fullPath) ?? target.relativePath,
          }
        : {}),
    },
    action,
  );
}
