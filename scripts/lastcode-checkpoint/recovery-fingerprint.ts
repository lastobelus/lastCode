// oxlint-disable effecttsgo/node-builtin-import -- Local Git orchestration intentionally uses host processes.
import { splitNul, git, splitLines } from "./git.ts";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";

const FINGERPRINT_DIFF_MAX_BUFFER = 64 * 1024 * 1024;

function isAutomationIgnoredPath(path: string): boolean {
  return (
    path === ".DS_Store" ||
    path.endsWith("/.DS_Store") ||
    path.startsWith(".vite-hooks/") ||
    path === "node_modules/" ||
    path.endsWith("/node_modules/") ||
    path.endsWith("/tsconfig.tsbuildinfo") ||
    path === "apps/marketing/.astro/"
  );
}

export function unexpectedIgnoredRecoveryPaths(worktree: string): ReadonlyArray<string> {
  return splitNul(
    git(
      worktree,
      ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all"],
      { cwd: worktree },
    ),
  )
    .filter((entry) => entry.startsWith("!! "))
    .map((entry) => entry.slice(3))
    .filter((path) => !isAutomationIgnoredPath(path));
}

function hasInitializedRecoverySubmodules(worktree: string): boolean {
  return Boolean(
    git(worktree, ["submodule", "foreach", "--quiet", "--recursive", "printf x"], {
      cwd: worktree,
    }),
  );
}

function trackedRecoveryPaths(worktree: string): ReadonlyArray<string> {
  return splitNul(
    git(worktree, ["ls-files", "--cached", "-z"], {
      cwd: worktree,
      maxBuffer: FINGERPRINT_DIFF_MAX_BUFFER,
    }),
  );
}

export function rebaseStateFiles(worktree: string): ReadonlyArray<string> {
  const gitDirectory = git(worktree, ["rev-parse", "--absolute-git-dir"], { cwd: worktree });
  const state: Array<string> = [];
  for (const directory of ["rebase-merge", "rebase-apply"]) {
    const root = NodePath.join(gitDirectory, directory);
    if (!NodeFS.existsSync(root)) continue;
    state.push(`${directory}\0directory\0${(NodeFS.lstatSync(root).mode & 0o7777).toString(8)}`);
    const visit = (path: string, relativePath: string) => {
      for (const entry of NodeFS.readdirSync(path, { withFileTypes: true }).sort((left, right) =>
        left.name.localeCompare(right.name),
      )) {
        const entryPath = NodePath.join(path, entry.name);
        const entryRelativePath = NodePath.join(relativePath, entry.name);
        const mode = (NodeFS.lstatSync(entryPath).mode & 0o7777).toString(8);
        if (entry.isDirectory()) {
          state.push(`${entryRelativePath}\0directory\0${mode}`);
          visit(entryPath, entryRelativePath);
        } else if (entry.isSymbolicLink()) {
          state.push(`${entryRelativePath}\0symlink\0${mode}\0${NodeFS.readlinkSync(entryPath)}`);
        } else {
          state.push(
            `${entryRelativePath}\0file\0${mode}\0${NodeFS.readFileSync(entryPath).toString("base64")}`,
          );
        }
      }
    };
    visit(root, directory);
  }
  return state;
}

export function checkpointRecoveryFingerprint(worktree: string, recoveryBranch: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const add = (label: string, value: string | Buffer) => {
    hash.update(label);
    hash.update("\0");
    hash.update(value);
    hash.update("\0");
  };
  add("branch", recoveryBranch);
  add(
    "active-branch",
    git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowFailure: true,
      cwd: worktree,
    }),
  );
  for (const ref of ["HEAD", "ORIG_HEAD", "REBASE_HEAD", `refs/heads/${recoveryBranch}`]) {
    add(ref, git(worktree, ["rev-parse", "--verify", ref], { allowFailure: true, cwd: worktree }));
  }
  const gitDirectory = git(worktree, ["rev-parse", "--absolute-git-dir"], { cwd: worktree });
  if (NodeFS.existsSync(NodePath.join(gitDirectory, "locked"))) {
    throw new Error("A locked recovery worktree prevents automatic retirement.");
  }
  const worktreeConfig = NodePath.join(gitDirectory, "config.worktree");
  if (NodeFS.existsSync(worktreeConfig)) {
    const stat = NodeFS.lstatSync(worktreeConfig);
    add("worktree-config-mode", (stat.mode & 0o7777).toString(8));
    add(
      "worktree-config",
      stat.isSymbolicLink()
        ? NodeFS.readlinkSync(worktreeConfig)
        : NodeFS.readFileSync(worktreeConfig),
    );
  } else {
    add("worktree-config", "missing");
  }
  if (hasInitializedRecoverySubmodules(worktree)) {
    throw new Error("Initialized recovery submodules prevent automatic retirement.");
  }
  const hiddenIndexEntry = splitNul(
    git(worktree, ["ls-files", "-v", "-z"], {
      cwd: worktree,
      maxBuffer: FINGERPRINT_DIFF_MAX_BUFFER,
    }),
  ).find((entry) => entry.startsWith("S ") || /^[a-z] /u.test(entry));
  if (hiddenIndexEntry) {
    throw new Error(
      `Hidden index flag on '${hiddenIndexEntry.slice(2)}' prevents automatic retirement.`,
    );
  }
  add(
    "status",
    git(worktree, ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { cwd: worktree }),
  );
  add(
    "worktree-diff",
    git(worktree, ["diff", "--binary", "--full-index", "--no-ext-diff"], {
      cwd: worktree,
      maxBuffer: FINGERPRINT_DIFF_MAX_BUFFER,
    }),
  );
  add(
    "index-diff",
    git(worktree, ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff"], {
      cwd: worktree,
      maxBuffer: FINGERPRINT_DIFF_MAX_BUFFER,
    }),
  );
  const trackedPaths = trackedRecoveryPaths(worktree);
  const trackedDirectories = new Set(["."]);
  for (const relativePath of trackedPaths) {
    let directory = NodePath.dirname(relativePath);
    while (directory !== ".") {
      trackedDirectories.add(directory);
      directory = NodePath.dirname(directory);
    }
  }
  for (const relativePath of [...trackedDirectories].sort()) {
    const path = relativePath === "." ? worktree : NodePath.join(worktree, relativePath);
    const stat = NodeFS.lstatSync(path);
    add(
      `tracked-directory:${relativePath}`,
      `${stat.isDirectory() ? "directory" : "other"}\0${(stat.mode & 0o7777).toString(8)}`,
    );
  }
  for (const relativePath of trackedPaths) {
    const path = NodePath.join(worktree, relativePath);
    try {
      const stat = NodeFS.lstatSync(path);
      const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : "file";
      if (stat.isDirectory() && NodeFS.readdirSync(path).length > 0) {
        throw new Error(
          `Nonempty deinitialized gitlink '${relativePath}' prevents automatic retirement.`,
        );
      }
      add(`tracked-mode:${relativePath}`, `${kind}\0${(stat.mode & 0o7777).toString(8)}`);
      let content: string | Buffer = "";
      if (stat.isSymbolicLink()) content = NodeFS.readlinkSync(path);
      else if (!stat.isDirectory()) content = NodeFS.readFileSync(path);
      add(`tracked-content:${relativePath}`, content);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        add(`tracked-mode:${relativePath}`, "missing");
        continue;
      }
      throw error;
    }
  }
  const untrackedPaths = splitLines(
    git(worktree, ["ls-files", "--others", "--exclude-standard"], { cwd: worktree }),
  );
  if (untrackedPaths.length > 0) {
    throw new Error(
      `Untracked recovery path '${untrackedPaths[0]}' prevents automatic retirement.`,
    );
  }
  const unexpectedIgnoredPath = unexpectedIgnoredRecoveryPaths(worktree)[0];
  if (unexpectedIgnoredPath) {
    throw new Error(
      `Ignored recovery path '${unexpectedIgnoredPath}' prevents automatic retirement.`,
    );
  }
  for (const state of rebaseStateFiles(worktree)) add("rebase-state", state);
  return hash.digest("hex");
}
