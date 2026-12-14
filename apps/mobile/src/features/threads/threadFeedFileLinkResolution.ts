import { needsWorkspaceBasenameLookup } from "@t3tools/shared/workspaceBasenameLookup";
import {
  findAgentDirectoryMatch,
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

type SearchRoot = Parameters<typeof findAgentDirectoryMatch>[2];
type FileLookup = {
  readonly searchRoot: SearchRoot;
  /** Undefined means the query failed. Null means the path does not exist. */
  readonly metadataOf: (path: string) => Promise<{ readonly kind: string } | null | undefined>;
  readonly otherProjectRoots: () => ReadonlyArray<string>;
  readonly agentRoots: () => ReadonlyArray<string>;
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
  if (workspaceLinkLookupQuery(linkPath, workspaceRoot) === null) return fallback;
  if (!input.hasReadScope()) return fallback;

  try {
    return await lookupRelativePath(relativePath, workspaceRoot, signal, lookup);
  } catch {
    return relativePath;
  }
}

async function lookupRelativePath(
  relativePath: string,
  workspaceRoot: string,
  signal: AbortSignal,
  lookup: FileLookup,
): Promise<string> {
  const originalPath = resolveWorkspaceFilePath(workspaceRoot, relativePath);
  const own = await lookup.searchRoot(workspaceRoot);
  const workspaceMatch = pickWorkspaceLinkMatch(relativePath, workspaceRoot, own.entries);
  const match = workspaceMatch ?? (await lookupOtherProjects(relativePath, own, lookup));

  if (signal.aborted) return relativePath;
  if (match === null) {
    return lookupAgentPaths(relativePath, originalPath, lookup);
  }
  if (match === relativePath) return relativePath;
  const original = await lookup.metadataOf(originalPath);
  if (original === undefined) return relativePath;
  // Another project's file never replaces a thread-local file the search missed.
  const localBasename = workspaceMatch !== null && needsWorkspaceBasenameLookup(relativePath);
  const canReplace = localBasename ? original?.kind !== "directory" : original === null;
  return canReplace ? match : relativePath;
}

async function lookupOtherProjects(
  relativePath: string,
  own: Awaited<ReturnType<SearchRoot>>,
  lookup: FileLookup,
) {
  const roots = lookup.otherProjectRoots();
  if (roots.length === 0) return null;
  const searches = await Promise.all(roots.map(lookup.searchRoot));
  return pickProjectLinkMatch(relativePath, [own, ...searches]);
}

async function lookupAgentPaths(relativePath: string, originalPath: string, lookup: FileLookup) {
  const roots = lookup.agentRoots();
  if (roots.length === 0) return relativePath;
  const paths = roots.map((root) => resolveWorkspaceFilePath(root, relativePath));
  const [original, ...found] = await Promise.all([originalPath, ...paths].map(lookup.metadataOf));
  if (original !== null) return relativePath;
  const literal = paths[found.findIndex((entry) => entry?.kind === "file")];
  if (literal !== undefined) return literal;
  if (!needsWorkspaceBasenameLookup(relativePath)) return relativePath;
  return (await findAgentDirectoryMatch(relativePath, roots, lookup.searchRoot)) ?? relativePath;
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
