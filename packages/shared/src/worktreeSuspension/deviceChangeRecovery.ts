// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { gitIdentity } from "./gitIdentity.ts";
import type {
  FileIdentity,
  GitWorktreeIdentity,
  GitWorktreeSuspensionSnapshot,
  WorktreeSuspensionJournal,
} from "./model.ts";
import { refuse } from "./model.ts";
import { identity, sameIdentity } from "./paths.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";

type DeviceChangeInput = {
  readonly operationId: string;
  readonly ownerBinding: string;
  readonly sourcePath: string;
  readonly expected: GitWorktreeIdentity;
};
type InspectedGit = Awaited<ReturnType<typeof gitIdentity>>;

const invalidAuthority = "the failed save does not identify the original and its retained trial";

const matchesRecordedWorkspace = (
  snapshot: GitWorktreeSuspensionSnapshot,
  journal: WorktreeSuspensionJournal,
  { operationId, ownerBinding, sourcePath, expected }: DeviceChangeInput,
) => {
  if (journal.operationId !== operationId || snapshot.ownerBinding !== ownerBinding) return false;
  if (snapshot.sourcePath !== sourcePath || journal.sourcePath !== sourcePath) return false;
  if (
    journal.sourceIdentity === undefined ||
    !sameIdentity(journal.sourceIdentity, expected.sourceIdentity)
  )
    return false;
  if (!sameIdentity(snapshot.sourceIdentity, expected.sourceIdentity)) return false;
  if (
    snapshot.gitDirectory !== expected.gitDirectory ||
    !sameIdentity(snapshot.gitDirectoryIdentity, expected.gitDirectoryIdentity)
  )
    return false;
  return (
    snapshot.commonDirectory === expected.commonDirectory &&
    sameIdentity(snapshot.commonIdentity, expected.commonIdentity)
  );
};

const requireDeviceChangeAuthority = (
  snapshot: GitWorktreeSuspensionSnapshot,
  journal: WorktreeSuspensionJournal,
  input: DeviceChangeInput,
  directory: () => string,
) => {
  if (journal.phase !== "verifying" && journal.phase !== "active") refuse(invalidAuthority);
  if (
    journal.isolatedPath !== undefined ||
    journal.restorePath !== undefined ||
    journal.destinationPath !== undefined
  )
    refuse(invalidAuthority);
  if (!matchesRecordedWorkspace(snapshot, journal, input)) refuse(invalidAuthority);
  const { trialPath, trialIdentity } = journal;
  if (trialPath === undefined || trialIdentity === undefined) refuse(invalidAuthority);
  if (
    NodePath.dirname(trialPath) !== directory() ||
    !/^trial-[a-f0-9-]{36}$/u.test(NodePath.basename(trialPath))
  )
    refuse(invalidAuthority);
  return { trialPath, trialIdentity };
};

const matchesOriginalGit = (
  current: InspectedGit,
  expected: GitWorktreeIdentity,
  snapshot: GitWorktreeSuspensionSnapshot,
) =>
  current.gitDirectory === expected.gitDirectory &&
  current.commonDirectory === expected.commonDirectory &&
  current.head === snapshot.head &&
  current.branch === snapshot.branch;

const matchesTrialGit = (
  trial: InspectedGit,
  current: InspectedGit,
  journal: WorktreeSuspensionJournal,
  snapshot: GitWorktreeSuspensionSnapshot,
) => {
  if (
    trial.gitDirectory !== journal.trialGitDirectory ||
    trial.gitDirectory === current.gitDirectory
  )
    return false;
  if (
    trial.commonDirectory !== current.commonDirectory ||
    !sameIdentity(trial.commonIdentity, current.commonIdentity)
  )
    return false;
  return trial.head === snapshot.head && trial.branch === null;
};

const verifyOriginalDirectories = async (
  directories: ReadonlyArray<readonly [string, FileIdentity, FileIdentity]>,
  capturedAt: number,
  matchesDeviceChange: (actual: FileIdentity, previous: FileIdentity) => boolean,
) => {
  const reason = "the original workspace directories could not be verified";
  for (const [name, previous, inspected] of directories) {
    const stat = await NodeFSP.lstat(name);
    if (!stat.isDirectory() || !sameIdentity(identity(stat), inspected)) refuse(reason);
    if (!matchesDeviceChange(inspected, previous)) refuse(reason);
    if (!(stat.birthtimeMs > 0 && Math.floor(stat.birthtimeMs) <= capturedAt)) refuse(reason);
  }
};

export const createDeviceChangeRecovery = (
  { read, readJournal, snapshotDirectory, transition }: SnapshotFiles,
  { validateRepository }: Pick<ReturnType<typeof createSnapshotVerification>, "validateRepository">,
) => {
  const keepOriginalAfterDeviceChange = async (id: string, input: DeviceChangeInput) => {
    const journal = await readJournal(id);
    const snapshot = await read(id);
    const { expected } = input;
    if (snapshot.version === 4) refuse(invalidAuthority);
    const trialProof = requireDeviceChangeAuthority(snapshot, journal, input, () =>
      snapshotDirectory(id),
    );
    const { trialPath, trialIdentity } = trialProof;
    const recordedDevice = expected.sourceIdentity.dev;

    const current = await gitIdentity(input.sourcePath);
    const trial = await gitIdentity(trialPath);
    const source = await NodeFSP.lstat(input.sourcePath);
    // Only the original workspace's volume can have a new device number.
    const matchesDeviceChange = (actual: FileIdentity, previous: FileIdentity) =>
      actual.ino === previous.ino &&
      (previous.dev === recordedDevice
        ? actual.dev === source.dev
        : actual.dev === previous.dev && actual.dev !== source.dev);
    const identityChanged = "the original or retained trial identity changed";
    if (source.dev === recordedDevice || !matchesOriginalGit(current, expected, snapshot))
      refuse(identityChanged);
    if (!matchesTrialGit(trial, current, journal, snapshot)) refuse(identityChanged);
    if (!matchesDeviceChange(identity(await NodeFSP.lstat(trialPath)), trialIdentity))
      refuse(identityChanged);

    await verifyOriginalDirectories(
      [
        [input.sourcePath, expected.sourceIdentity, identity(source)],
        [current.gitDirectory, expected.gitDirectoryIdentity, current.gitDirectoryIdentity],
        [current.commonDirectory, expected.commonIdentity, current.commonIdentity],
      ],
      Date.parse(snapshot.createdAt),
      matchesDeviceChange,
    );
    // The per-save refs tie these matching directory inodes to this capture across a device change.
    // Use the new device only for this check. The manifest and the trial retain their original identities.
    await validateRepository({
      ...snapshot,
      commonIdentity: current.commonIdentity,
    });
    if (JSON.stringify(await readJournal(id)) !== JSON.stringify(journal))
      refuse("the failed save journal changed");
    if (journal.phase === "verifying") await transition(journal, "active");
    return {
      snapshot,
      nativeIdentity: {
        sourceIdentity: identity(source),
        gitDirectory: current.gitDirectory,
        gitDirectoryIdentity: current.gitDirectoryIdentity,
        commonDirectory: current.commonDirectory,
        commonIdentity: current.commonIdentity,
      } satisfies GitWorktreeIdentity,
    };
  };

  return keepOriginalAfterDeviceChange;
};
