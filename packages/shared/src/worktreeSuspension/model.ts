export interface WorktreeSuspensionLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxFileBytes: number;
  readonly reserveBytes: number;
}

export const WORKSPACE_REVIEW_REQUIRED_PREFIX = "Workspace needs review:";

// oxlint-disable-next-line effecttsgo/extends-native-error -- This native Promise store exposes errors that the server maps at its Effect boundary.
export class WorktreeSuspensionError extends Error {
  readonly reason: string;
  constructor(reason: string, reviewPath?: string) {
    super(
      reviewPath === undefined
        ? `Workspace kept: ${reason}`
        : `${WORKSPACE_REVIEW_REQUIRED_PREFIX} ${reason} (${JSON.stringify(reviewPath)})`,
    );
    this.reason = reason;
    this.name = "WorktreeSuspensionError";
  }
}

export interface SuspensionMetadata {
  readonly attributes: ReadonlyArray<SuspensionAttribute>;
  readonly hiddenPaths: ReadonlyArray<string>;
}

export interface SuspensionAttribute {
  readonly path: string;
  readonly name: string;
  readonly hex: string;
}

export type SuspensionEntry =
  | { readonly path: string; readonly kind: "directory"; readonly mode: number }
  | {
      readonly path: string;
      readonly kind: "file";
      readonly mode: number;
      readonly size: number;
      readonly hash: string;
    }
  | {
      readonly path: string;
      readonly kind: "symlink";
      readonly mode: number;
      readonly target: string;
    };

export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface SuspensionHardlink {
  readonly path: string;
  readonly target: string;
}

interface SuspensionFilesystemSnapshot {
  readonly id: string;
  readonly operationId: string;
  readonly ownerBinding: string;
  readonly createdAt: string;
  readonly sourcePath: string;
  readonly sourceIdentity: FileIdentity;
  readonly attributes?: ReadonlyArray<SuspensionAttribute>;
  readonly hiddenPaths?: ReadonlyArray<string>;
  readonly hardlinks?: ReadonlyArray<SuspensionHardlink>;
  readonly rootMode: number;
  readonly rootUid: number;
  readonly rootGid: number;
  readonly omitsRegenerableDirectories?: true;
  readonly entries: ReadonlyArray<SuspensionEntry>;
  readonly rawBytes: number;
  readonly savedBytes: number;
}

export interface GitWorktreeSuspensionSnapshot extends SuspensionFilesystemSnapshot {
  readonly version: 1 | 2 | 3;
  readonly kind?: "git";
  readonly gitDirectory: string;
  readonly gitDirectoryIdentity: FileIdentity;
  readonly commonDirectory: string;
  readonly commonIdentity: FileIdentity;
  readonly head: string;
  readonly branch: string | null;
  readonly indexTree: string;
  readonly headRef: string;
  readonly indexRef: string;
  readonly gitFiles: ReadonlyArray<SuspensionEntry>;
  readonly gitRefs: ReadonlyArray<
    { readonly ref: string; readonly object: string } & (
      | { readonly type: "commit" | "tag" }
      | { readonly type: "tree"; readonly source: "AUTO_MERGE" }
    )
  >;
}

export interface ScratchWorktreeSuspensionSnapshot extends SuspensionFilesystemSnapshot {
  readonly version: 4;
  readonly kind: "scratch";
  readonly head: null;
  readonly branch: null;
}

export type WorktreeSuspensionSnapshot =
  | GitWorktreeSuspensionSnapshot
  | ScratchWorktreeSuspensionSnapshot;

export type SnapshotRefs = Pick<
  GitWorktreeSuspensionSnapshot,
  "commonDirectory" | "commonIdentity" | "headRef" | "head" | "indexRef" | "indexTree" | "gitRefs"
>;

export type GitWorktreeIdentity = Pick<
  GitWorktreeSuspensionSnapshot,
  "sourceIdentity" | "gitDirectory" | "gitDirectoryIdentity" | "commonDirectory" | "commonIdentity"
>;

export interface CaptureInput {
  readonly sourcePath: string;
  readonly snapshotId?: string;
  readonly operationId: string;
  readonly ownerBinding: string;
  readonly kind?: "scratch";
}

export type WorktreeSuspensionPhase =
  | "capturing"
  | "capture-cleanup"
  | "capture-cancelled"
  | "verifying"
  | "ready"
  | "isolating"
  | "isolated"
  | "removing"
  | "suspended"
  | "restoring"
  | "restored"
  | "active"
  | "discard-intent"
  | "discarding"
  | "discarded";

export interface WorktreeSuspensionJournal {
  readonly version: 1;
  readonly snapshotId: string;
  readonly kind?: "git" | "scratch";
  readonly operationId: string;
  readonly phase: WorktreeSuspensionPhase;
  readonly sourcePath?: string;
  readonly sourceIdentity?: FileIdentity;
  readonly isolatedPath?: string;
  readonly restorePath?: string;
  readonly destinationPath?: string;
  readonly restoreIdentity?: FileIdentity;
  readonly restoreGitDirectory?: string;
  readonly restoreContainerIdentity?: FileIdentity;
  readonly trialPath?: string;
  readonly trialIdentity?: FileIdentity;
  readonly trialGitDirectory?: string;
  readonly requestedBranch?: string | null;
  readonly requestedBranchExplicit?: boolean;
  readonly branch?: string;
  readonly discardPreviousPhase?: "active" | "suspended";
  readonly captureRefs?: SnapshotRefs;
  readonly discard?: SnapshotRefs | { readonly kind: "scratch" };
}

export interface WorktreeSuspensionStoreOptions {
  readonly storeRoot: string;
  readonly limits?: Partial<WorktreeSuspensionLimits>;
  /** Failure injection occurs only after the named boundary is durable. */
  readonly onBoundary?: (phase: WorktreeSuspensionPhase, snapshotId: string) => Promise<void>;
}

export function refuse(reason: string, reviewPath?: string): never {
  throw new WorktreeSuspensionError(reason, reviewPath);
}
