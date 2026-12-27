// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { atomicJson, syncDirectory, syncFile } from "./durability.ts";
import type { createFreshScratchWorkspace } from "./freshScratch.ts";
import { checkoutFreshFiles, createFreshContentsCheck, readFreshTree } from "./freshGitContents.ts";
import { gitIdentity } from "./gitIdentity.ts";
import { inventory } from "./inventory.ts";
import type { FileIdentity, WorktreeSuspensionLimits } from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, validId, within } from "./paths.ts";
import { privateDirectory, readPrivateJson } from "./privateDirectory.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";

type FreshJournal = {
  version: 1;
  operationId: string;
  head: string;
  branch: string;
  destination: string;
  commonDirectory: string;
  commonIdentity: FileIdentity;
  containerIdentity?: FileIdentity;
  checkoutIdentity?: FileIdentity;
  gitDirectory?: string;
  gitDirectoryIdentity?: FileIdentity;
  published?: boolean;
};

type FreshPaths = { filename: string; destination: string; container: string; checkout: string };
type FreshAuthority = Pick<
  FreshJournal,
  | "version"
  | "operationId"
  | "head"
  | "branch"
  | "destination"
  | "commonDirectory"
  | "commonIdentity"
>;

const loadFreshJournal = async (
  { filename, destination, container }: FreshPaths,
  authority: FreshAuthority,
): Promise<FreshJournal> => {
  if (!(await exists(filename))) {
    if ((await exists(destination)) || (await exists(container)))
      refuse("the fresh-worktree destination is occupied");
    await atomicJson(filename, authority);
    return authority;
  }
  const journal = await readPrivateJson(
    filename,
    64 * 1024,
    "the fresh-worktree journal is invalid",
    (value) => value as FreshJournal,
  );
  const reason = "the fresh-worktree authority changed";
  const keys = [
    "version",
    "operationId",
    "head",
    "branch",
    "destination",
    "commonDirectory",
  ] as const;
  for (const key of keys) if (journal[key] !== authority[key]) refuse(reason);
  if (!sameIdentity(journal.commonIdentity, authority.commonIdentity)) refuse(reason);
  return journal;
};

const assertCheckoutIdentity = async (
  root: string,
  current: Awaited<ReturnType<typeof gitIdentity>>,
  journal: FreshJournal,
) => {
  const reason = "the fresh-worktree Git identity changed";
  if (current.commonDirectory !== journal.commonDirectory || current.head !== journal.head)
    refuse(reason);
  if (current.branch !== null && current.branch !== journal.branch) refuse(reason);
  if (
    journal.checkoutIdentity !== undefined &&
    !sameIdentity(identity(await NodeFSP.lstat(root)), journal.checkoutIdentity)
  )
    refuse(reason);
  if (
    journal.gitDirectoryIdentity !== undefined &&
    (!sameIdentity(current.gitDirectoryIdentity, journal.gitDirectoryIdentity) ||
      current.gitDirectory !== journal.gitDirectory)
  )
    refuse(reason);
};

const prepareStagingArea = async (container: string, recorded: FileIdentity | undefined) => {
  const existed = await exists(container);
  await privateDirectory(container);
  if (!existed) return;
  if (recorded === undefined) {
    if ((await NodeFSP.readdir(container)).length !== 0)
      refuse("the fresh-worktree staging area has no ownership proof");
    return;
  }
  if (!sameIdentity(identity(await NodeFSP.lstat(container)), recorded))
    refuse("the fresh-worktree staging area changed");
};

const prepareCheckout = async (
  { filename, destination, container, checkout }: FreshPaths,
  journal: FreshJournal,
  limits: WorktreeSuspensionLimits,
) => {
  const { commonDirectory, head } = journal;
  let root = checkout;
  if (await exists(destination)) {
    if (journal.checkoutIdentity === undefined || (await exists(checkout)))
      refuse("the fresh-worktree destination is occupied");
    root = destination;
  } else {
    await prepareStagingArea(container, journal.containerIdentity);
    journal = { ...journal, containerIdentity: identity(await NodeFSP.lstat(container)) };
    await atomicJson(filename, journal);
    if (!(await exists(checkout)))
      await git(commonDirectory, [
        "worktree",
        "add",
        "--no-checkout",
        "--detach",
        "--",
        checkout,
        head,
      ]);
  }
  const current = await gitIdentity(root);
  await assertCheckoutIdentity(root, current, journal);
  if (
    journal.checkoutIdentity === undefined &&
    (await inventory(root, limits)).entries.length !== 0
  )
    refuse("the fresh-worktree was populated before its identity was recorded");
  journal = {
    ...journal,
    checkoutIdentity: identity(await NodeFSP.lstat(root)),
    gitDirectory: current.gitDirectory,
    gitDirectoryIdentity: current.gitDirectoryIdentity,
  };
  await atomicJson(filename, journal);
  return { root, journal };
};

const publishCheckout = async (
  { destination, container, checkout }: FreshPaths,
  journal: FreshJournal,
  checkContents: ReturnType<typeof createFreshContentsCheck>,
) => {
  const { commonDirectory, branch, head } = journal;
  const gitDirectory = journal.gitDirectory!;
  await checkoutFreshFiles(checkout, head);
  const contents = await checkContents(checkout, true);
  for (const entry of contents.entries)
    if (entry.kind === "file") await syncFile(NodePath.join(checkout, entry.path));
  for (let index = contents.entries.length - 1; index >= 0; index -= 1) {
    const entry = contents.entries[index]!;
    if (entry.kind === "directory") await syncDirectory(NodePath.join(checkout, entry.path));
  }
  await syncDirectory(checkout);
  const existingBranch = await gitText(commonDirectory, [
    "for-each-ref",
    "--format=%(objectname)",
    branch,
  ]);
  if (existingBranch !== "" && existingBranch !== head) refuse("the fresh-worktree branch changed");
  if (existingBranch === "") await git(commonDirectory, ["update-ref", branch, head, ""]);
  await git(checkout, ["symbolic-ref", "HEAD", branch]);
  await syncFile(NodePath.join(gitDirectory, "HEAD"));
  await syncFile(NodePath.join(gitDirectory, "index"));
  if (await exists(destination)) refuse("the fresh-worktree destination became occupied");
  await git(commonDirectory, ["worktree", "move", "--", checkout, destination]);
  await syncFile(NodePath.join(gitDirectory, "gitdir"));
  await syncFile(NodePath.join(destination, ".git"));
  await NodeFSP.rmdir(container);
  await syncDirectory(NodePath.dirname(destination));
};

const authorizeFreshRequest = async ({
  head,
  branchName,
  repositoryRoot,
  destination,
  storeRoot,
  branch,
}: {
  head: string;
  branchName: string;
  repositoryRoot: string;
  destination: string;
  storeRoot: string;
  branch: string;
}) => {
  if (
    !/^[a-f0-9]{40,64}$/u.test(head) ||
    !branchName.startsWith("suspension/fresh-") ||
    within(storeRoot, destination) ||
    within(destination, storeRoot)
  )
    refuse("the fresh-worktree request is invalid");
  await noLinkedAncestors(NodePath.dirname(destination));
  const commonDirectory = await NodeFSP.realpath(
    await gitText(repositoryRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const commonIdentity = identity(await NodeFSP.lstat(commonDirectory));
  if ((await gitText(commonDirectory, ["rev-parse", "--verify", `${head}^{commit}`])) !== head)
    refuse("the fresh-worktree base is unavailable");
  await git(commonDirectory, ["check-ref-format", branch]);
  return { commonDirectory, commonIdentity };
};

const verifyFreshPublication = async ({
  destination,
  head,
  branch,
  commonDirectory,
}: FreshAuthority) => {
  const published = await gitIdentity(destination);
  if (
    published.head !== head ||
    published.branch !== branch ||
    (await gitText(destination, ["write-tree"])) !==
      (await gitText(commonDirectory, ["rev-parse", `${head}^{tree}`]))
  )
    refuse("the fresh-worktree publication changed");
};

export const createFreshGitWorkspace = (
  {
    createFreshScratch,
  }: Pick<ReturnType<typeof createFreshScratchWorkspace>, "createFreshScratch">,
  { initialize, snapshotDirectory, storeRoot, limits, freeSpace }: SnapshotFiles,
) => {
  const createFresh = async (
    input:
      | {
          readonly kind: "scratch";
          readonly operationId: string;
          readonly destinationPath: string;
        }
      | {
          readonly kind?: undefined;
          readonly operationId: string;
          readonly repositoryRoot: string;
          readonly destinationPath: string;
          readonly head: string;
          readonly branchName: string;
        },
  ) => {
    if (input.kind === "scratch") return createFreshScratch(input);
    await initialize();
    const operationId = validId(input.operationId);
    const directory = snapshotDirectory(`fresh-${operationId}`);
    await privateDirectory(directory);
    const filename = NodePath.join(directory, "fresh.json");
    const destination = NodePath.resolve(input.destinationPath);
    const container = NodePath.join(
      NodePath.dirname(destination),
      `.suspension-fresh-${operationId}`,
    );
    const checkout = NodePath.join(container, "checkout");
    const paths = { filename, destination, container, checkout };
    const branch = `refs/heads/${input.branchName}`;
    const { commonDirectory, commonIdentity } = await authorizeFreshRequest({
      head: input.head,
      branchName: input.branchName,
      repositoryRoot: input.repositoryRoot,
      destination,
      storeRoot,
      branch,
    });
    const authority: FreshAuthority = {
      version: 1,
      operationId,
      head: input.head,
      branch,
      destination,
      commonDirectory,
      commonIdentity,
    };
    const pending = await loadFreshJournal(paths, authority);
    const { expected, bytes } = await readFreshTree(commonDirectory, input.head, limits);
    await freeSpace(NodePath.dirname(destination), bytes + 64 * 1024 * 1024);
    const checkContents = createFreshContentsCheck(commonDirectory, input.head, limits, expected);
    const { root, journal } = await prepareCheckout(paths, pending, limits);
    await checkContents(root, root === destination);
    if (root === checkout) await publishCheckout(paths, journal, checkContents);
    await verifyFreshPublication(authority);
    await atomicJson(filename, { ...journal, published: true });
    return { path: destination, branch, head: input.head };
  };
  return { createFresh };
};
