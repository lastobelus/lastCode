// oxlint-disable effecttsgo/node-builtin-import -- These real linked-worktree fixtures test the native filesystem and Git preservation boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { createWorktreeSuspensionStore } from "./worktreeSuspension.ts";
import { createGeneratedBuildStage } from "./generatedBuildOwnership.ts";
import * as HostProcess from "./HostProcess.ts";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:child_process", { spy: true });

const execute = NodeUtil.promisify(NodeChildProcess.execFile);
const git = async (cwd: string, ...args: ReadonlyArray<string>) =>
  (await execute("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout.trim();

const fixture = async ({
  repositoryName = "repository",
  workspaceName = "workspace",
}: {
  repositoryName?: string;
  workspaceName?: string;
} = {}) => {
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worktree-suspension-"));
  const root = await NodeFSP.realpath(temporary);
  const repository = NodePath.join(root, repositoryName);
  const workspace = NodePath.join(root, workspaceName);
  await NodeFSP.mkdir(repository);
  await git(repository, "init", "--initial-branch=main");
  await git(repository, "config", "user.email", "fixture@example.invalid");
  await git(repository, "config", "user.name", "Fixture");
  await NodeFSP.writeFile(NodePath.join(repository, "tracked.txt"), "base\n");
  await NodeFSP.writeFile(NodePath.join(repository, "deleted.txt"), "delete\n");
  await NodeFSP.writeFile(NodePath.join(repository, "staged-delete.txt"), "staged delete\n");
  await NodeFSP.writeFile(NodePath.join(repository, "binary"), Buffer.from([0, 255, 10, 0]));
  await NodeFSP.writeFile(NodePath.join(repository, ".gitignore"), "notes/\n");
  await NodeFSP.writeFile(
    NodePath.join(repository, ".gitattributes"),
    "filtered filter=sentinel\n",
  );
  await NodeFSP.writeFile(NodePath.join(repository, "filtered"), "BASE\n");
  await git(repository, "add", ".");
  await git(repository, "commit", "-m", "fixture");
  await git(repository, "worktree", "add", "-b", "task", workspace, "HEAD");
  const head = await git(workspace, "rev-parse", "HEAD");
  await NodeFSP.writeFile(NodePath.join(workspace, "tracked.txt"), "staged\n");
  await git(workspace, "add", "tracked.txt");
  await NodeFSP.writeFile(NodePath.join(workspace, "tracked.txt"), "unstaged\n");
  await NodeFSP.unlink(NodePath.join(workspace, "deleted.txt"));
  await git(workspace, "rm", "staged-delete.txt");
  await NodeFSP.writeFile(NodePath.join(workspace, "staged-add"), "staged added\n");
  await git(workspace, "add", "staged-add");
  await NodeFSP.writeFile(NodePath.join(workspace, "staged-add"), "working added\n");
  await NodeFSP.mkdir(NodePath.join(workspace, "notes"));
  await NodeFSP.writeFile(NodePath.join(workspace, "notes", "private"), "ignored note\n");
  await NodeFSP.mkdir(NodePath.join(workspace, "empty"));
  await NodeFSP.symlink("../outside", NodePath.join(workspace, "link"));
  await NodeFSP.chmod(NodePath.join(workspace, "tracked.txt"), 0o751);
  await NodeFSP.writeFile(NodePath.join(workspace, "binary"), Buffer.from([255, 0, 12, 0, 42]));
  const sentinel = NodePath.join(root, "unexpected-execution");
  const hook = NodePath.join(repository, ".git", "hooks", "post-checkout");
  await NodeFSP.writeFile(hook, `#!/bin/sh\nprintf hook >> '${sentinel}'\n`);
  await NodeFSP.chmod(hook, 0o755);
  await git(
    repository,
    "config",
    "filter.sentinel.clean",
    `printf filter >> '${sentinel}'; printf 'BASE\\n'`,
  );
  await git(repository, "config", "filter.sentinel.smudge", `printf filter >> '${sentinel}'; cat`);
  await NodeFSP.writeFile(NodePath.join(workspace, "filtered"), "RAW DIFFERENT\n");
  const store = createWorktreeSuspensionStore({ storeRoot: NodePath.join(root, "saved") });
  return {
    root,
    repository,
    workspace,
    head,
    sentinel,
    store,
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
};

const scratchFixture = async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "scratch-suspension-")),
  );
  const workspace = NodePath.join(root, "scratch");
  const storeRoot = NodePath.join(root, "saved");
  await NodeFSP.mkdir(workspace, { mode: 0o750 });
  await NodeFSP.mkdir(NodePath.join(workspace, "empty"), { mode: 0o751 });
  await NodeFSP.writeFile(NodePath.join(workspace, "private"), "all scratch bytes\n", {
    mode: 0o640,
  });
  await NodeFSP.link(NodePath.join(workspace, "private"), NodePath.join(workspace, "alias"));
  await NodeFSP.symlink("../outside", NodePath.join(workspace, "link"));
  const store = createWorktreeSuspensionStore({ storeRoot });
  return {
    root,
    workspace,
    storeRoot,
    store,
    capture: () =>
      store.capture({
        kind: "scratch",
        sourcePath: workspace,
        snapshotId: "scratch",
        operationId: "scratch-op",
        ownerBinding: "scratch-owner",
      }),
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
};

it("round-trips a complete native scratch folder without Git identity or payload shortcuts", async () => {
  await using test = await scratchFixture();
  const finderInfo = "0123456789abcdef".repeat(4);
  if (HostProcess.Platform.defaultValue() === "darwin")
    await execute("/usr/bin/xattr", [
      "-swx",
      "com.apple.FinderInfo",
      finderInfo,
      NodePath.join(test.workspace, "empty"),
    ]);
  const original = await test.store.inspectScratchSource(test.workspace);
  const snapshot = await test.capture();
  if (HostProcess.Platform.defaultValue() === "darwin")
    expect(snapshot.attributes).toContainEqual({
      path: "empty",
      name: "com.apple.FinderInfo",
      hex: finderInfo,
    });
  expect(snapshot).toMatchObject({
    version: 4,
    kind: "scratch",
    head: null,
    branch: null,
    sourceIdentity: original.sourceIdentity,
  });
  for (const name of [
    "gitDirectory",
    "commonDirectory",
    "gitFiles",
    "gitRefs",
    "indexTree",
    "headRef",
    "indexRef",
  ])
    expect(snapshot).not.toHaveProperty(name);
  const file = snapshot.entries.find((entry) => entry.kind === "file");
  if (file?.kind !== "file") throw new Error("scratch file missing");
  expect(
    NodeZlib.gunzipSync(
      await NodeFSP.readFile(
        NodePath.join(test.storeRoot, snapshot.id, "objects", `${file.hash}.gz`),
      ),
    ).toString(),
  ).toBe("all scratch bytes\n");
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => undefined,
  });
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  const restarted = createWorktreeSuspensionStore({ storeRoot: test.storeRoot });
  expect(await restarted.restore(snapshot.id, { destinationPath: test.workspace })).toMatchObject({
    path: test.workspace,
    head: null,
    branch: null,
  });
  expect(await restarted.verifyRestored(snapshot.id)).toMatchObject({ head: null, branch: null });
  if (HostProcess.Platform.defaultValue() === "darwin")
    expect(
      (
        await execute("/usr/bin/xattr", [
          "-spx",
          "com.apple.FinderInfo",
          NodePath.join(test.workspace, "empty"),
        ])
      ).stdout
        .replace(/\s/gu, "")
        .toLowerCase(),
    ).toBe(finderInfo);
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
    "all scratch bytes\n",
  );
  expect((await NodeFSP.lstat(test.workspace)).mode & 0o777).toBe(0o750);
  expect((await NodeFSP.lstat(NodePath.join(test.workspace, "empty"))).mode & 0o777).toBe(0o751);
  expect((await NodeFSP.lstat(NodePath.join(test.workspace, "private"))).mode & 0o777).toBe(0o640);
  expect((await NodeFSP.lstat(NodePath.join(test.workspace, "private"))).ino).toBe(
    (await NodeFSP.lstat(NodePath.join(test.workspace, "alias"))).ino,
  );
  expect(await NodeFSP.readlink(NodePath.join(test.workspace, "link"))).toBe("../outside");
  await restarted.finalizeRestore(snapshot.id);
  await restarted.beginDiscard(snapshot.id);
  await restarted.cancelDiscardIntent(snapshot.id);
  const interruptedDiscard = createWorktreeSuspensionStore({
    storeRoot: test.storeRoot,
    onBoundary: async (phase) => {
      if (phase === "discarding") throw new Error("discard interrupted");
    },
  });
  await expect(
    interruptedDiscard.discard(snapshot.id, { commit: async () => undefined }),
  ).rejects.toThrow("discard interrupted");
  await NodeFSP.unlink(NodePath.join(test.storeRoot, snapshot.id, "manifest.json"));
  await restarted.purgeDiscard(snapshot.id);
  expect((await restarted.readJournal(snapshot.id)).phase).toBe("discarded");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
    "all scratch bytes\n",
  );
});

it.each([".git", "nested/.git"])(
  "keeps scratch folders containing unsupported %s",
  async (name) => {
    await using test = await scratchFixture();
    await NodeFSP.mkdir(NodePath.join(test.workspace, name), { recursive: true });
    await expect(test.capture()).rejects.toThrow("repositories are unsupported");
    expect((await NodeFSP.lstat(NodePath.join(test.workspace, name))).isDirectory()).toBe(true);
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
      "all scratch bytes\n",
    );
  },
);

it.each(["nested bare repository", "external hardlink", "special file", "file limit"] as const)(
  "keeps scratch sources with unsupported %s",
  async (kind) => {
    await using test = await scratchFixture();
    if (kind === "nested bare repository") {
      const nested = NodePath.join(test.workspace, "bare");
      await NodeFSP.mkdir(NodePath.join(nested, "objects"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(nested, "refs"));
      await NodeFSP.writeFile(NodePath.join(nested, "HEAD"), "ref: refs/heads/main\n");
    } else if (kind === "external hardlink") {
      await NodeFSP.link(
        NodePath.join(test.workspace, "private"),
        NodePath.join(test.root, "external"),
      );
    } else if (kind === "special file") {
      await execute("mkfifo", [NodePath.join(test.workspace, "pipe")]);
    }
    const store = createWorktreeSuspensionStore({
      storeRoot: test.storeRoot,
      ...(kind === "file limit" ? { limits: { maxFileBytes: 4 } } : {}),
    });
    await expect(
      store.capture({
        kind: "scratch",
        sourcePath: test.workspace,
        snapshotId: "scratch",
        operationId: "scratch-op",
        ownerBinding: "scratch-owner",
      }),
    ).rejects.toThrow();
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
      "all scratch bytes\n",
    );
  },
);

it("keeps a scratch original when .git appears after capture or during removal preparation", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  await test.store.trialRestore(snapshot.id);
  await NodeFSP.writeFile(NodePath.join(test.workspace, ".git"), "new repository");
  await expect(
    test.store.isolate(snapshot.id, { quarantineParent: NodePath.join(test.root, "quarantine") }),
  ).rejects.toThrow("repositories are unsupported");
  await NodeFSP.unlink(NodePath.join(test.workspace, ".git"));
  const isolated = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await test.store.prepareRemoval(snapshot.id);
  await NodeFSP.writeFile(NodePath.join(isolated.isolatedPath!, ".git"), "late repository");
  await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow("changed before removal");
  await test.store.reconcileRemoval(snapshot.id);
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, ".git"), "utf8")).toBe(
    "late repository",
  );
});

it("records scratch kind before a failed capture and cleans it up after restart", async () => {
  await using test = await scratchFixture();
  const interrupted = createWorktreeSuspensionStore({
    storeRoot: test.storeRoot,
    onBoundary: async (phase) => {
      if (phase === "capturing") throw new Error("capture interrupted");
    },
  });
  await expect(
    interrupted.capture({
      kind: "scratch",
      sourcePath: test.workspace,
      snapshotId: "scratch",
      operationId: "scratch-op",
      ownerBinding: "scratch-owner",
    }),
  ).rejects.toThrow("capture interrupted");
  expect(await test.store.readJournal("scratch")).toMatchObject({
    kind: "scratch",
    phase: "capturing",
  });
  await expect(
    test.store.cleanupIncompleteCapture("scratch", { operationId: "wrong" }),
  ).rejects.toThrow("operation changed");
  await test.store.cleanupIncompleteCapture("scratch", { operationId: "scratch-op" });
  expect((await test.store.readJournal("scratch")).phase).toBe("capture-cancelled");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
    "all scratch bytes\n",
  );
});

it("retains a scratch folder when root .git is introduced during capture", async () => {
  await using test = await scratchFixture();
  const store = createWorktreeSuspensionStore({
    storeRoot: test.storeRoot,
    onBoundary: async (phase) => {
      if (phase === "capturing")
        await NodeFSP.writeFile(NodePath.join(test.workspace, ".git"), "introduced during capture");
    },
  });
  await expect(
    store.capture({
      kind: "scratch",
      sourcePath: test.workspace,
      snapshotId: "scratch",
      operationId: "scratch-op",
      ownerBinding: "scratch-owner",
    }),
  ).rejects.toThrow("repositories are unsupported");
  await test.store.cleanupIncompleteCapture("scratch", { operationId: "scratch-op" });
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, ".git"), "utf8")).toBe(
    "introduced during capture",
  );
});

it("validates scratch manifest version and durable journal kind before using its payload", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  const filename = NodePath.join(test.storeRoot, snapshot.id, "manifest.json");
  await NodeFSP.writeFile(filename, JSON.stringify({ ...snapshot, kind: "git" }));
  await expect(test.store.read(snapshot.id)).rejects.toThrow("format is unsupported");
  await NodeFSP.writeFile(filename, JSON.stringify({ ...snapshot, headRef: "fabricated" }));
  await expect(test.store.read(snapshot.id)).rejects.toThrow("contains Git identity");
  await NodeFSP.writeFile(filename, JSON.stringify(snapshot));
  const journalFilename = NodePath.join(test.storeRoot, snapshot.id, "journal.json");
  const journal = await test.store.readJournal(snapshot.id);
  await NodeFSP.writeFile(journalFilename, JSON.stringify({ ...journal, kind: "git" }));
  await expect(test.store.read(snapshot.id)).rejects.toThrow("operation does not match");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
    "all scratch bytes\n",
  );
});

it("refuses scratch removal and restoration when the full payload is lost", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  await test.store.trialRestore(snapshot.id);
  const payloads = NodePath.join(test.storeRoot, snapshot.id, "objects");
  const payload = NodePath.join(payloads, (await NodeFSP.readdir(payloads))[0]!);
  const bytes = await NodeFSP.readFile(payload);
  await NodeFSP.unlink(payload);
  await expect(
    test.store.isolate(snapshot.id, { quarantineParent: NodePath.join(test.root, "quarantine") }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
    "all scratch bytes\n",
  );
  await NodeFSP.writeFile(payload, bytes, { mode: 0o600 });
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => undefined,
  });
  await NodeFSP.unlink(payload);
  await expect(
    test.store.restore(snapshot.id, { destinationPath: test.workspace }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("suspended");
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["isolating", "isolated", "removing", "suspended"] as const)(
  "recovers scratch suspension interrupted at %s",
  async (boundary) => {
    await using test = await scratchFixture();
    const snapshot = await test.capture();
    await test.store.trialRestore(snapshot.id);
    const interrupted = createWorktreeSuspensionStore({
      storeRoot: test.storeRoot,
      onBoundary: async (phase) => {
        if (phase === boundary) throw new Error("suspension interrupted");
      },
    });
    const isolate = () =>
      interrupted.isolate(snapshot.id, {
        quarantineParent: NodePath.join(test.root, "quarantine"),
      });
    if (boundary === "isolating" || boundary === "isolated")
      await expect(isolate()).rejects.toThrow("suspension interrupted");
    else {
      await isolate();
      if (boundary === "removing")
        await expect(interrupted.prepareRemoval(snapshot.id)).rejects.toThrow(
          "suspension interrupted",
        );
      else
        await expect(interrupted.removeIsolated(snapshot.id)).rejects.toThrow(
          "suspension interrupted",
        );
    }
    const restarted = createWorktreeSuspensionStore({ storeRoot: test.storeRoot });
    if (boundary === "suspended") {
      await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
      await restarted.restore(snapshot.id, { destinationPath: test.workspace });
    } else expect((await restarted.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
      "all scratch bytes\n",
    );
  },
);

it.each([1, 2, 3, 4])("resumes scratch restoration after durable boundary %s", async (boundary) => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => undefined,
  });
  let boundaries = 0;
  const interrupted = createWorktreeSuspensionStore({
    storeRoot: test.storeRoot,
    onBoundary: async (phase) => {
      if (phase === "restoring" && ++boundaries === boundary)
        throw new Error("restore interrupted");
    },
  });
  await expect(
    interrupted.restore(snapshot.id, { destinationPath: test.workspace }),
  ).rejects.toThrow("restore interrupted");
  const journal = await test.store.readJournal(snapshot.id);
  if (boundary === 3)
    await NodeFSP.writeFile(NodePath.join(journal.restorePath!, "alias"), "all", { mode: 0o600 });
  const restarted = createWorktreeSuspensionStore({ storeRoot: test.storeRoot });
  expect(await restarted.resumeRestore(snapshot.id)).toMatchObject({
    path: test.workspace,
    head: null,
    branch: null,
  });
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "private"), "utf8")).toBe(
    "all scratch bytes\n",
  );
  await restarted.finalizeRestore(snapshot.id);
});

it("resumes a scratch trial after recording its owned root", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  const interrupted = createWorktreeSuspensionStore({
    storeRoot: test.storeRoot,
    onBoundary: async (phase, id) => {
      if (phase === "verifying" && (await test.store.readJournal(id)).trialIdentity !== undefined)
        throw new Error("trial interrupted");
    },
  });
  await expect(interrupted.trialRestore(snapshot.id)).rejects.toThrow("trial interrupted");
  const journal = await test.store.readJournal(snapshot.id);
  await NodeFSP.writeFile(NodePath.join(journal.trialPath!, "alias"), "all", { mode: 0o600 });
  await test.store.trialRestore(snapshot.id);
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("ready");
  await expect(NodeFSP.lstat(journal.trialPath!)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reconciles a scratch removal completed before its final journal write", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  await test.store.trialRestore(snapshot.id);
  const isolated = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await test.store.prepareRemoval(snapshot.id);
  await NodeFSP.rm(isolated.isolatedPath!, { recursive: true });
  const restarted = createWorktreeSuspensionStore({ storeRoot: test.storeRoot });
  expect((await restarted.reconcileRemoval(snapshot.id)).status).toBe("suspended");
  expect(await restarted.restore(snapshot.id, { destinationPath: test.workspace })).toMatchObject({
    head: null,
    branch: null,
  });
});

it("retains scratch removal remnants and refuses replaced restore staging", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  await test.store.trialRestore(snapshot.id);
  const isolated = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await test.store.prepareRemoval(snapshot.id);
  const remove = NodeFSP.rm;
  using _failure = vi.spyOn(NodeFSP, "rm").mockImplementation(async (target, options) => {
    if (target === isolated.isolatedPath) {
      await NodeFSP.unlink(NodePath.join(isolated.isolatedPath!, "private"));
      throw new Error("asynchronous removal interrupted");
    }
    return remove(target, options);
  });
  await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow(
    "asynchronous removal interrupted",
  );
  const restarted = createWorktreeSuspensionStore({ storeRoot: test.storeRoot });
  expect((await restarted.reconcileRemoval(snapshot.id)).status).toBe("restore-required");
  const destination = NodePath.join(test.root, "recovered");
  await restarted.stageRestore(snapshot.id, { destinationPath: destination });
  const journal = await restarted.readJournal(snapshot.id);
  await NodeFSP.rename(
    NodePath.dirname(journal.restorePath!),
    `${NodePath.dirname(journal.restorePath!)}-kept`,
  );
  await NodeFSP.mkdir(NodePath.dirname(journal.restorePath!), { mode: 0o700 });
  await expect(restarted.publishRestore(snapshot.id)).rejects.toThrow("container identity changed");
  expect(await NodeFSP.readFile(NodePath.join(isolated.isolatedPath!, "alias"), "utf8")).toBe(
    "all scratch bytes\n",
  );
  await expect(NodeFSP.lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
});

it("creates and resumes an empty fresh scratch folder without Git authority", async () => {
  await using test = await scratchFixture();
  const destinationPath = NodePath.join(test.root, "fresh");
  const input = { kind: "scratch" as const, operationId: "fresh-scratch", destinationPath };
  expect(await test.store.createFresh(input)).toEqual({
    path: destinationPath,
    head: null,
    branch: null,
  });
  expect(await NodeFSP.readdir(destinationPath)).toEqual([]);
  const restarted = createWorktreeSuspensionStore({ storeRoot: test.storeRoot });
  expect(await restarted.createFresh(input)).toEqual({
    path: destinationPath,
    head: null,
    branch: null,
  });
  await NodeFSP.writeFile(NodePath.join(destinationPath, "new"), "user data");
  await expect(restarted.createFresh(input)).rejects.toThrow("unknown contents");
  expect(await NodeFSP.readFile(NodePath.join(destinationPath, "new"), "utf8")).toBe("user data");
});

it.each([
  ["ordinary names", "repository", "workspace"],
  ["spaces", "repository space", "workspace space"],
  ["a workspace newline", "repository", "workspace\nline"],
  ["a repository newline", "repository\nline", "workspace"],
] as const)("inspects linked Git paths with %s", async (_, repositoryName, workspaceName) => {
  await using test = await fixture({ repositoryName, workspaceName });
  const active = await test.store.inspectActiveSource(test.workspace);
  expect(active).toMatchObject({
    gitDirectory: await git(test.workspace, "rev-parse", "--absolute-git-dir"),
    commonDirectory: NodePath.join(test.repository, ".git"),
    head: test.head,
    branch: "refs/heads/task",
  });
  expect(await test.store.inspectSource(test.workspace)).toEqual(active);
});

it("round-trips physical asar files and directories in a linked worktree", async () => {
  await execute(process.execPath, [
    NodeURL.fileURLToPath(new URL("./__fixtures__/worktree-suspension-asar.ts", import.meta.url)),
  ]);
});

it("reports a nested Git directory as an unsupported repository", async () => {
  await using test = await fixture();
  const nested = NodePath.join(test.workspace, "nested", ".git");
  await NodeFSP.mkdir(nested, { recursive: true });
  await expect(
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "nested-repository",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow("nested repositories are unsupported");
  expect((await NodeFSP.stat(nested)).isDirectory()).toBe(true);
});

it.each(["read", "readJournal"] as const)(
  "keeps a missing snapshot read-only through %s before capture",
  async (method) => {
    await using test = await fixture();
    const root = NodePath.join(test.root, "saved");
    await expect(test.store[method]("pending")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    await NodeFSP.mkdir(root, { mode: 0o700 });
    await expect(test.store[method]("pending")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await NodeFSP.readdir(root)).toEqual([]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      snapshotId: "pending",
      operationId: "pending-operation",
      ownerBinding: "fixture-owner",
    });
    expect(snapshot.id).toBe("pending");
    expect((await test.store.readJournal(snapshot.id)).phase).toBe("verifying");
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "preserves hidden flags on actual Finder-style workspace entries",
  async () => {
    await using test = await fixture();
    await NodeFSP.writeFile(NodePath.join(test.workspace, ".DS_Store"), "finder data");
    const names = ["", "notes", ".DS_Store", "tracked.txt", "link"];
    for (const name of names)
      await execute("/usr/bin/chflags", ["-h", "hidden", NodePath.join(test.workspace, name)]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "hidden-flags",
      ownerBinding: "fixture-owner",
    });
    expect(snapshot.version).toBe(2);
    const manifestPath = NodePath.join(test.root, "saved", snapshot.id, "manifest.json");
    await NodeFSP.writeFile(manifestPath, JSON.stringify({ ...snapshot, version: 1 }));
    await expect(test.store.read(snapshot.id)).rejects.toThrow("snapshot format is unsupported");
    await NodeFSP.writeFile(manifestPath, JSON.stringify(snapshot));
    await test.store.trialRestore(snapshot.id);
    await test.store.isolate(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
    });
    await test.store.removeIsolated(snapshot.id);
    await test.store.restore(snapshot.id, { destinationPath: test.workspace });
    for (const name of names)
      expect(
        (
          await execute("/usr/bin/stat", ["-f", "%f", NodePath.join(test.workspace, name)])
        ).stdout.trim(),
      ).toBe("32768");
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, ".DS_Store"), "utf8")).toBe(
      "finder data",
    );
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "refuses hidden metadata on the excluded Git pointer before hashing content",
  async () => {
    await using test = await fixture();
    const pointer = NodePath.join(test.workspace, ".git");
    const contents = await NodeFSP.readFile(pointer);
    await execute("/usr/bin/chflags", ["hidden", pointer]);
    using reads = vi.spyOn(NodeFSP, "open");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "hidden-git-pointer",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("filesystem flags are unsupported");
    expect(
      reads.mock.calls.filter(
        ([name]) =>
          typeof name === "string" &&
          name.startsWith(`${test.workspace}/`) &&
          !name.endsWith("/.git"),
      ),
    ).toEqual([]);
    expect(await NodeFSP.readFile(pointer)).toEqual(contents);
    expect((await execute("/usr/bin/stat", ["-f", "%f", pointer])).stdout.trim()).toBe("32768");
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "retains a workspace whose hidden flag changes after verification",
  async () => {
    await using test = await fixture();
    const file = NodePath.join(test.workspace, "tracked.txt");
    await execute("/usr/bin/chflags", ["hidden", file]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "changed-flags",
      ownerBinding: "fixture-owner",
    });
    await test.store.trialRestore(snapshot.id);
    await execute("/usr/bin/chflags", ["nohidden", file]);
    await expect(
      test.store.isolate(snapshot.id, { quarantineParent: NodePath.join(test.root, "quarantine") }),
    ).rejects.toThrow("workspace contents changed");
    expect(await NodeFSP.readFile(file, "utf8")).toBe("unstaged\n");
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "refuses unsupported filesystem flags before hashing content",
  async () => {
    await using test = await fixture();
    const file = NodePath.join(test.workspace, "tracked.txt");
    await execute("/usr/bin/chflags", ["nodump", file]);
    using reads = vi.spyOn(NodeFSP, "open");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "unsupported-flags",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("filesystem flags are unsupported");
    expect(
      reads.mock.calls.filter(
        ([name]) =>
          typeof name === "string" &&
          name.startsWith(`${test.workspace}/`) &&
          !name.endsWith("/.git"),
      ),
    ).toEqual([]);
    expect(await NodeFSP.readFile(file, "utf8")).toBe("unstaged\n");
    expect((await execute("/usr/bin/stat", ["-f", "%f", file])).stdout.trim()).toBe("1");
  },
);

it
  .runIf(HostProcess.Platform.defaultValue() === "darwin")
  .each([
    "",
    "tracked.txt",
    "notes",
    "../saved",
    "../repository/.git/worktrees/workspace",
    "../repository/.git/worktrees/workspace/HEAD",
  ])(
  "refuses unsupported xattrs at '%s' and retains source bytes and metadata",
  async (relative) => {
    await using test = await fixture();
    const path = NodePath.join(test.workspace, relative);
    if (relative === "../saved") await NodeFSP.mkdir(path, { mode: 0o700 });
    const attribute = "com.apple.provenance.fixture";
    await execute("/usr/bin/xattr", ["-sw", attribute, "retain me", path]);
    const indexPath = NodePath.join(test.repository, ".git", "worktrees", "workspace", "index");
    const index = await NodeFSP.readFile(indexPath);
    using reads = vi.spyOn(NodeFSP, "open");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "xattr",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("extended attributes are unsupported");
    // Private Git inventory follows the workspace inventory.
    if (!relative.startsWith("../repository/"))
      expect(
        reads.mock.calls.filter(
          ([name]) =>
            typeof name === "string" &&
            name.startsWith(`${test.workspace}/`) &&
            !name.endsWith("/.git"),
        ),
      ).toEqual([]);
    expect(await NodeFSP.readFile(indexPath)).toEqual(index);
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
      "unstaged\n",
    );
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes", "private"), "utf8")).toBe(
      "ignored note\n",
    );
    expect((await execute("/usr/bin/xattr", ["-sp", attribute, path])).stdout.trim()).toBe(
      "retain me",
    );
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "roundtrips OS-managed provenance without filtering native metadata",
  async () => {
    await using test = await fixture();
    const saved = NodePath.join(test.root, "saved");
    const gitDirectory = NodePath.join(test.repository, ".git", "worktrees", "workspace");
    await NodeFSP.mkdir(saved, { mode: 0o700 });
    const paths = [
      saved,
      test.workspace,
      NodePath.join(test.workspace, "tracked.txt"),
      NodePath.join(test.workspace, ".git"),
      gitDirectory,
      NodePath.join(gitDirectory, "HEAD"),
      NodePath.join(gitDirectory, "index"),
    ];
    const status = () =>
      git(test.workspace, "-c", "filter.sentinel.clean=cat", "status", "--porcelain=v1", "-z");
    const statusBefore = await status();
    for (const path of paths)
      await execute("/usr/bin/xattr", [
        "-swx",
        "com.apple.provenance",
        "0102001122334455667788",
        path,
      ]);
    const provenance = () =>
      Promise.all(
        paths.map(
          async (path) =>
            (await execute("/usr/bin/xattr", ["-spx", "com.apple.provenance", path])).stdout,
        ),
      );
    const before = await provenance();
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "provenance",
      ownerBinding: "fixture-owner",
    });
    expect(snapshot.attributes?.some((item) => item.name === "com.apple.provenance")).not.toBe(
      true,
    );
    await test.store.trialRestore(snapshot.id);
    expect(await provenance()).toEqual(before);
    await test.store.suspend(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
      guard: async () => {},
    });
    await test.store.restore(snapshot.id, { destinationPath: test.workspace });
    expect(await status()).toBe(statusBefore);
    expect(await git(test.workspace, "rev-parse", "HEAD")).toBe(test.head);
    expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
      "unstaged\n",
    );
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes", "private"), "utf8")).toBe(
      "ignored note\n",
    );
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin").each(["outside", "malformed"])(
  "rejects unverified provenance listing paths: %s",
  async (kind) => {
    await using test = await fixture();
    const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
    const listing =
      kind === "outside"
        ? `${NodePath.join(test.root, "outside")}: com.apple.provenance\n`
        : "com.apple.provenance\n";
    using _listing = vi.spyOn(NodeChildProcess, "execFile").mockImplementation(((
      ...parameters: Parameters<typeof NodeChildProcess.execFile>
    ) => {
      if (
        parameters[0] === "/usr/bin/xattr" &&
        parameters[1]?.[0] === "-rs" &&
        parameters[1][1] === test.workspace
      )
        return native.execFile("/usr/bin/printf", ["%s", listing], parameters[2], parameters[3]);
      return native.execFile(...parameters);
    }) as typeof NodeChildProcess.execFile);
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "unverified-provenance",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("extended attribute paths could not be verified");
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
      "unstaged\n",
    );
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "drops benign system attributes while preserving user metadata and file bytes",
  async () => {
    await using test = await fixture();
    await NodeFSP.writeFile(NodePath.join(test.workspace, ".DS_Store"), "finder data");
    const extra = [
      { path: ".DS_Store", name: "com.apple.ResourceFork", hex: "0001ff00" },
      { path: "notes", name: "com.apple.metadata:_kMDItemUserTags", hex: "" },
    ];
    for (const item of extra)
      await execute("/usr/bin/xattr", [
        "-swx",
        item.name,
        item.hex,
        NodePath.join(test.workspace, item.path),
      ]);
    const value = "0123456789abcdef".repeat(4);
    const benign = [
      "com.apple.FinderInfo",
      "com.apple.lastuseddate#PS",
      "com.apple.fileprovider.ignore#P",
    ];
    for (const name of ["", "notes", ".DS_Store", "tracked.txt", "link"])
      for (const attribute of benign)
        await execute("/usr/bin/xattr", [
          "-swx",
          attribute,
          value,
          NodePath.join(test.workspace, name),
        ]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "finder",
      ownerBinding: "fixture-owner",
    });
    const manifest = NodePath.join(test.root, "saved", snapshot.id, "manifest.json");
    const legacy = {
      ...snapshot,
      attributes: [
        ...(snapshot.attributes ?? []),
        { path: "tracked.txt", name: "com.apple.FinderInfo", hex: value },
      ],
    };
    delete legacy.omitsRegenerableDirectories;
    await NodeFSP.writeFile(manifest, JSON.stringify(legacy));
    await test.store.trialRestore(snapshot.id);
    await test.store.isolate(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
    });
    await test.store.removeIsolated(snapshot.id);
    await test.store.restore(snapshot.id, { destinationPath: test.workspace });
    expect(snapshot.attributes?.some((item) => benign.includes(item.name))).not.toBe(true);
    for (const item of extra)
      expect(
        (
          await execute("/usr/bin/xattr", [
            "-spx",
            item.name,
            NodePath.join(test.workspace, item.path),
          ])
        ).stdout
          .replace(/\s/gu, "")
          .toLowerCase(),
      ).toBe(item.hex);
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, ".DS_Store"), "utf8")).toBe(
      "finder data",
    );
  },
);

it
  .runIf(HostProcess.Platform.defaultValue() === "darwin")
  .each(["", "notes", "tracked.txt", "link"])(
  "retains the isolated checkout when attributes change at '%s', including after removal preparation",
  async (relative) => {
    await using test = await fixture();
    const attribute = "com.apple.metadata:_kMDItemUserTags";
    await execute("/usr/bin/xattr", [
      "-swx",
      attribute,
      "0001ff",
      NodePath.join(test.workspace, relative),
    ]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "attribute-change",
      ownerBinding: "fixture-owner",
    });
    await test.store.trialRestore(snapshot.id);
    const isolated = await test.store.isolate(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
    });
    const path = NodePath.join(isolated.isolatedPath!, relative);
    await execute("/usr/bin/xattr", ["-swx", attribute, "0002ff", path]);
    await expect(test.store.verifyIsolated(snapshot.id)).rejects.toThrow("contents changed");
    await execute("/usr/bin/xattr", ["-swx", attribute, "0001ff", path]);
    await test.store.prepareRemoval(snapshot.id);
    await execute("/usr/bin/xattr", ["-sd", attribute, path]);
    await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow("changed before removal");
    expect(
      await NodeFSP.readFile(NodePath.join(isolated.isolatedPath!, "tracked.txt"), "utf8"),
    ).toBe("unstaged\n");
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin").each([64 * 1024 + 1, 128 * 1024])(
  "bounds %i-byte attribute values before hashing and validates saved attribute records",
  async (bytes) => {
    await using test = await fixture();
    const path = NodePath.join(test.workspace, "tracked.txt");
    await execute("/usr/bin/xattr", ["-swx", "com.apple.ResourceFork", "ab".repeat(bytes), path]);
    using reads = vi.spyOn(NodeFSP, "open");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "attribute-limit",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow(
      `Workspace needs review: extended attributes exceed the value limit or are invalid (${JSON.stringify(path)})`,
    );
    expect(
      reads.mock.calls.filter(
        ([name]) =>
          typeof name === "string" &&
          name.startsWith(`${test.workspace}/`) &&
          !name.endsWith("/.git"),
      ),
    ).toEqual([]);
    await execute("/usr/bin/xattr", ["-sd", "com.apple.ResourceFork", path]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "attribute-manifest",
      ownerBinding: "fixture-owner",
    });
    const manifest = NodePath.join(test.root, "saved", snapshot.id, "manifest.json");
    const attribute = { path: "tracked.txt", name: "com.apple.ResourceFork", hex: "00" };
    for (const attributes of [
      [{ ...attribute, path: "../outside" }],
      [{ ...attribute, name: "com.apple.provenance" }],
      [{ ...attribute, hex: "0x" }],
      [{ ...attribute, hex: "00".repeat(64 * 1024 + 1) }],
      [attribute, attribute],
      Array.from({ length: 4097 }, () => attribute),
    ]) {
      await NodeFSP.writeFile(manifest, JSON.stringify({ ...snapshot, attributes }));
      await expect(test.store.read(snapshot.id)).rejects.toThrow("extended attributes");
    }
    // Already deployed version 1 snapshots remain readable without metadata fields.
    await NodeFSP.writeFile(manifest, JSON.stringify({ ...snapshot, version: 1 }));
    expect((await test.store.read(snapshot.id)).version).toBe(1);
    expect((await test.store.read(snapshot.id)).attributes).toBeUndefined();
    await test.store.trialRestore(snapshot.id);
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "keeps the original and a recoverable snapshot when an attribute write fails in trial restore",
  async () => {
    await using test = await fixture();
    await execute("/usr/bin/xattr", [
      "-swx",
      "com.apple.ResourceFork",
      "01".repeat(32),
      NodePath.join(test.workspace, "tracked.txt"),
    ]);
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "attribute-write",
      ownerBinding: "fixture-owner",
    });
    const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
    const original = native.execFile;
    using _failure = vi.spyOn(NodeChildProcess, "execFile").mockImplementation(((
      ...parameters: Parameters<typeof NodeChildProcess.execFile>
    ) => {
      const [program, args] = parameters;
      if (program === "/usr/bin/xattr" && args?.[0] === "-swx")
        return original("/usr/bin/false", [], parameters[2], parameters[3]);
      return original(...parameters);
    }) as typeof NodeChildProcess.execFile);
    await expect(test.store.trialRestore(snapshot.id)).rejects.toThrow(
      "xattr could not complete verification",
    );
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
      "unstaged\n",
    );
    await test.store.verify(snapshot.id);
  },
);

it.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "rejects an unreadable attribute and the aggregate byte limit before hashing",
  async () => {
    await using test = await fixture();
    const path = NodePath.join(test.workspace, "tracked.txt");
    await execute("/usr/bin/xattr", ["-swx", "com.apple.ResourceFork", "ab".repeat(1024), path]);
    const bounded = createWorktreeSuspensionStore({
      storeRoot: NodePath.join(test.root, "bounded"),
      limits: { maxBytes: 512 },
    });
    await expect(
      bounded.capture({
        sourcePath: test.workspace,
        operationId: "attribute-bytes",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("extended attributes exceed the byte limit");
    const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
    const original = native.execFile;
    using _failure = vi.spyOn(NodeChildProcess, "execFile").mockImplementation(((
      ...parameters: Parameters<typeof NodeChildProcess.execFile>
    ) => {
      if (parameters[0] === "/usr/bin/xattr" && parameters[1]?.[0] === "-spx")
        return original("/usr/bin/false", [], parameters[2], parameters[3]);
      return original(...parameters);
    }) as typeof NodeChildProcess.execFile);
    using reads = vi.spyOn(NodeFSP, "open");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "attribute-read",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("xattr could not complete verification");
    expect(
      reads.mock.calls.filter(
        ([name]) =>
          typeof name === "string" &&
          name.startsWith(`${test.workspace}/`) &&
          !name.endsWith("/.git"),
      ),
    ).toEqual([]);
  },
);

it("retains Linux sources when attribute inspection reports metadata or fails", async () => {
  await using test = await fixture();
  using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("linux");
  const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
  using inspect = vi.spyOn(NodeChildProcess, "execFile");
  for (const program of ["/usr/bin/printf", "/usr/bin/false"]) {
    inspect.mockImplementation(((...parameters: Parameters<typeof NodeChildProcess.execFile>) => {
      if (parameters[0] === "getfattr")
        return native.execFile(program, ["user.fixture=value"], parameters[2], parameters[3]);
      return native.execFile(...parameters);
    }) as typeof NodeChildProcess.execFile);
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "linux-attributes",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow(
      program.endsWith("printf")
        ? "extended attributes are unsupported"
        : "getfattr could not complete verification",
    );
  }
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});

it("preserves a real dirty linked worktree privately, isolates it, survives GC, and restores exact raw and staged state", async () => {
  await using test = await fixture();
  const indexBefore = await NodeFSP.readFile(
    NodePath.join(test.repository, ".git", "worktrees", "workspace", "index"),
  );
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    snapshotId: "roundtrip",
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  expect(
    await NodeFSP.readFile(
      NodePath.join(test.repository, ".git", "worktrees", "workspace", "index"),
    ),
  ).toEqual(indexBefore);
  expect(snapshot.rawBytes).toBeGreaterThan(0);
  expect(snapshot.savedBytes).toBeGreaterThan(0);
  expect(snapshot.entries).toContainEqual({ path: "empty", kind: "directory", mode: 0o755 });
  await test.store.trialRestore(snapshot.id);
  const isolated = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await NodeFSP.readFile(NodePath.join(isolated.isolatedPath!, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  await test.store.verifyIsolated(snapshot.id);
  await test.store.removeIsolated(snapshot.id);
  await expect(NodeFSP.lstat(isolated.isolatedPath!)).rejects.toMatchObject({ code: "ENOENT" });
  await git(test.repository, "branch", "-D", "task");
  await git(test.repository, "reflog", "expire", "--expire=now", "--all");
  await git(test.repository, "gc", "--prune=now");
  const restored = await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  expect(restored.head).toBe(test.head);
  expect(await git(test.workspace, "rev-parse", "HEAD")).toBe(test.head);
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  expect(await git(test.workspace, "show", ":staged-add")).toBe("staged added");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "staged-add"), "utf8")).toBe(
    "working added\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "filtered"), "utf8")).toBe(
    "RAW DIFFERENT\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes", "private"), "utf8")).toBe(
    "ignored note\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "binary"))).toEqual(
    Buffer.from([255, 0, 12, 0, 42]),
  );
  expect(await NodeFSP.readlink(NodePath.join(test.workspace, "link"))).toBe("../outside");
  expect((await NodeFSP.stat(NodePath.join(test.workspace, "tracked.txt"))).mode & 0o777).toBe(
    0o751,
  );
  expect(await NodeFSP.readdir(NodePath.join(test.workspace, "empty"))).toEqual([]);
  await expect(NodeFSP.lstat(NodePath.join(test.workspace, "deleted.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(
    NodeFSP.lstat(NodePath.join(test.workspace, "staged-delete.txt")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(NodeFSP.lstat(test.sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  await test.store.finalizeRestore(snapshot.id);
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("active");
});

it("reclaims interrupted capture payloads and partial pins only while the original remains", async () => {
  await using test = await fixture();
  let captures = 0;
  const store = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "incomplete"),
    onBoundary: async (phase) => {
      if (phase === "capturing" && ++captures === 2) throw new Error("capture interrupted");
    },
  });
  await expect(
    store.capture({
      sourcePath: test.workspace,
      snapshotId: "incomplete",
      operationId: "capture-job",
      ownerBinding: "owner",
    }),
  ).rejects.toThrow("capture interrupted");
  const directory = NodePath.join(test.root, "incomplete", "incomplete");
  expect((await NodeFSP.readdir(NodePath.join(directory, "objects"))).length).toBeGreaterThan(0);
  const journal = await store.readJournal("incomplete");
  expect(journal.captureRefs).toBeDefined();
  await git(test.repository, "update-ref", journal.captureRefs!.headRef, journal.captureRefs!.head);
  await expect(
    store.cleanupIncompleteCapture("incomplete", { operationId: "another-job" }),
  ).rejects.toThrow("operation changed");
  await store.cleanupIncompleteCapture("incomplete", { operationId: "capture-job" });
  expect((await store.readJournal("incomplete")).phase).toBe("capture-cancelled");
  expect(await NodeFSP.readdir(directory)).toEqual(["journal.json"]);
  expect(await git(test.repository, "for-each-ref", "refs/lastcode/suspension/incomplete/")).toBe(
    "",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes/private"), "utf8")).toBe(
    "ignored note\n",
  );
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  await store.cleanupIncompleteCapture("incomplete", { operationId: "capture-job" });
});

it("retains unknown capture-store additions and resumes an interrupted exact cleanup", async () => {
  await using test = await fixture();
  let captures = 0;
  let interruptCleanup = true;
  const root = NodePath.join(test.root, "partial");
  const store = createWorktreeSuspensionStore({
    storeRoot: root,
    onBoundary: async (phase) => {
      if (phase === "capturing" && ++captures === 2) throw new Error("capture interrupted");
      if (phase === "capture-cleanup" && interruptCleanup) throw new Error("cleanup interrupted");
    },
  });
  await expect(
    store.capture({
      sourcePath: test.workspace,
      snapshotId: "partial",
      operationId: "job",
      ownerBinding: "owner",
    }),
  ).rejects.toThrow("capture interrupted");
  const note = NodePath.join(root, "partial", "retained-note");
  await NodeFSP.writeFile(note, "unknown addition", { mode: 0o600 });
  await expect(store.cleanupIncompleteCapture("partial", { operationId: "job" })).rejects.toThrow(
    "unknown additions",
  );
  expect(await NodeFSP.readFile(note, "utf8")).toBe("unknown addition");
  expect((await store.readJournal("partial")).phase).toBe("capturing");
  await NodeFSP.unlink(note);
  await expect(store.cleanupIncompleteCapture("partial", { operationId: "job" })).rejects.toThrow(
    "cleanup interrupted",
  );
  interruptCleanup = false;
  const restarted = createWorktreeSuspensionStore({ storeRoot: root });
  await restarted.cleanupIncompleteCapture("partial", { operationId: "job" });
  expect((await restarted.readJournal("partial")).phase).toBe("capture-cancelled");
  expect(await NodeFSP.readdir(NodePath.join(root, "partial"))).toEqual(["journal.json"]);
});

it("never treats a published recovery manifest as an incomplete capture", async () => {
  await using test = await fixture();
  const saved = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "job",
    ownerBinding: "owner",
  });
  await expect(
    test.store.cleanupIncompleteCapture(saved.id, { operationId: "job" }),
  ).rejects.toThrow("complete or unresolved");
  await test.store.verify(saved.id);
});

it("retains the original and drains payload writes after a failed durability flush", async () => {
  await using test = await fixture();
  const storeRoot = NodePath.join(test.root, "flush-failure");
  const store = createWorktreeSuspensionStore({ storeRoot });
  const index = NodePath.join(test.repository, ".git", "worktrees", "workspace", "index");
  const originalIndex = await NodeFSP.readFile(index);
  const { open } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
  let attempts = 0;
  let completed = 0;
  const intercepted = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (
      typeof args[0] === "string" &&
      args[0].startsWith(storeRoot) &&
      args[0].endsWith(".tmp") &&
      NodePath.basename(NodePath.dirname(args[0])) === "objects"
    ) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const attempt = ++attempts;
        try {
          if (attempt === 1)
            throw Object.assign(new Error("injected payload flush failure"), { code: "ENOSPC" });
          await sync();
        } finally {
          completed += 1;
        }
      };
    }
    return handle;
  });
  try {
    await expect(
      store.capture({
        sourcePath: test.workspace,
        snapshotId: "failed",
        operationId: "job",
        ownerBinding: "owner",
      }),
    ).rejects.toThrow("injected payload flush failure");
  } finally {
    intercepted.mockRestore();
  }
  expect(attempts).toBeGreaterThan(0);
  expect(completed).toBe(attempts);
  expect(await NodeFSP.readFile(index)).toEqual(originalIndex);
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes/private"), "utf8")).toBe(
    "ignored note\n",
  );
  await expect(
    NodeFSP.lstat(NodePath.join(storeRoot, "failed", "manifest.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await store.cleanupIncompleteCapture("failed", { operationId: "job" });
  expect(await NodeFSP.readdir(NodePath.join(storeRoot, "failed"))).toEqual(["journal.json"]);
});

it("cancels only uncommitted discard intent and restores its exact prior phase", async () => {
  await using test = await fixture();
  const saved = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "job",
    ownerBinding: "owner",
  });
  await test.store.keepOriginal(saved.id);
  await test.store.beginDiscard(saved.id);
  const restarted = createWorktreeSuspensionStore({ storeRoot: NodePath.join(test.root, "saved") });
  expect((await restarted.cancelDiscardIntent(saved.id)).phase).toBe("active");
  await restarted.verify(saved.id);
  await restarted.beginDiscard(saved.id);
  await restarted.commitDiscard(saved.id);
  await expect(restarted.cancelDiscardIntent(saved.id)).rejects.toThrow("after commitment");
  expect((await restarted.readJournal(saved.id)).phase).toBe("discarding");
});

it("returns a cancelled absent-workspace discard to suspended without restoring files", async () => {
  await using test = await fixture();
  const saved = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "job",
    ownerBinding: "owner",
  });
  await test.store.trialRestore(saved.id);
  await test.store.isolate(saved.id, { quarantineParent: NodePath.join(test.root, "quarantine") });
  await test.store.removeIsolated(saved.id);
  await test.store.beginDiscard(saved.id);
  expect((await test.store.cancelDiscardIntent(saved.id)).phase).toBe("suspended");
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  await test.store.verify(saved.id);
});

it("keeps late edits and rolls isolation back when a fresh guard refuses", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  await expect(
    test.store.suspend(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
      guard: async ({ isolatedPath }) => {
        await NodeFSP.writeFile(NodePath.join(isolatedPath, "late-note"), "arrived late");
        throw new Error("native consumer arrived");
      },
    }),
  ).rejects.toThrow("native consumer arrived");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "late-note"), "utf8")).toBe(
    "arrived late",
  );
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("ready");
});

it.each([false, true])(
  "keeps the original for external hardlinks, intent-to-add, and bounded capture (mixed group: %s)",
  async (mixed) => {
    await using test = await fixture();
    await NodeFSP.link(
      NodePath.join(test.workspace, "tracked.txt"),
      NodePath.join(test.root, "external-hardlink"),
    );
    if (mixed)
      await NodeFSP.link(
        NodePath.join(test.workspace, "tracked.txt"),
        NodePath.join(test.workspace, "notes", "installed"),
      );
    using reads = vi.spyOn(NodeFSP, "open");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "operation",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow(
      `hardlinked files extend outside the retained workspace and its ignored dependencies (${JSON.stringify(NodePath.join(test.workspace, mixed ? "notes/installed" : "tracked.txt"))})`,
    );
    expect(
      reads.mock.calls.filter(
        ([name]) =>
          typeof name === "string" &&
          name.startsWith(`${test.workspace}/`) &&
          !name.endsWith("/.git"),
      ),
    ).toEqual([]);
    await NodeFSP.unlink(NodePath.join(test.root, "external-hardlink"));
    if (mixed) await NodeFSP.unlink(NodePath.join(test.workspace, "notes", "installed"));
    await NodeFSP.writeFile(NodePath.join(test.workspace, "intent"), "intent");
    await git(test.workspace, "add", "--intent-to-add", "intent");
    await expect(
      test.store.capture({
        sourcePath: test.workspace,
        operationId: "operation",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("extended Git index");
    const bounded = createWorktreeSuspensionStore({
      storeRoot: NodePath.join(test.root, "bounded"),
      limits: { maxBytes: 1 },
    });
    await expect(
      bounded.capture({
        sourcePath: test.workspace,
        operationId: "operation",
        ownerBinding: "fixture-owner",
      }),
    ).rejects.toThrow("byte limit");
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
      "unstaged\n",
    );
  },
);

it.each([
  "ignored",
  "unignored",
  "tracked",
  "removed-from-index",
  "ignored-parent",
  "ignored-parent-tracked",
  "case-variant",
  "normalization-variant",
] as const)("excludes only ignored untracked generated directories (%s)", async (kind) => {
  await using test = await fixture();
  const protectedParent = kind.startsWith("ignored-parent");
  const caseVariant = kind === "case-variant";
  const normalizationVariant = kind === "normalization-variant";
  const trackedVariant = caseVariant || normalizationVariant;
  const retainedDirectory = protectedParent || trackedVariant;
  const relative = protectedParent
    ? "tmp/node_modules"
    : caseVariant
      ? "build"
      : normalizationVariant
        ? "cafe\u0301/build"
        : "apps/web/node_modules";
  const directory = NodePath.join(test.workspace, relative);
  if (trackedVariant) {
    const originalRelative = caseVariant ? "Build" : "caf\u00e9/build";
    const original = NodePath.join(test.workspace, originalRelative);
    await NodeFSP.mkdir(original, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(original, "payload"), "committed\n");
    await git(test.workspace, "add", "--force", `${originalRelative}/payload`);
    await git(
      test.workspace,
      "commit",
      "--only",
      "-m",
      "tracked directory",
      "--",
      `${originalRelative}/payload`,
    );
    await NodeFSP.rename(
      NodePath.join(test.workspace, caseVariant ? "Build" : "caf\u00e9"),
      NodePath.join(test.workspace, caseVariant ? "build" : "cafe\u0301"),
    );
  } else await NodeFSP.mkdir(directory, { recursive: true });
  const file = NodePath.join(directory, "payload");
  await NodeFSP.writeFile(file, "x".repeat(8192));
  if (protectedParent) {
    await NodeFSP.mkdir(NodePath.join(test.workspace, "tmp/build"));
    await NodeFSP.writeFile(NodePath.join(test.workspace, "tmp/build/notes.txt"), "user notes");
  }
  if (kind === "ignored-parent-tracked") {
    await NodeFSP.writeFile(NodePath.join(test.workspace, "tmp/.gitkeep"), "tracked parent\n");
    await git(test.workspace, "add", "--force", "tmp/.gitkeep");
  }
  if (kind !== "unignored")
    await NodeFSP.appendFile(
      NodePath.join(test.workspace, ".gitignore"),
      protectedParent ? "tmp/\n" : trackedVariant ? "build/\n" : "node_modules/\n",
    );
  if (kind === "tracked" || kind === "removed-from-index")
    await git(test.workspace, "add", "--force", `${relative}/payload`);
  if (kind === "removed-from-index") {
    await git(
      test.workspace,
      "commit",
      "--only",
      "-m",
      "tracked generated file",
      "--",
      `${relative}/payload`,
    );
    await git(test.workspace, "rm", "--cached", "--", `${relative}/payload`);
  }
  const store = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "bounded"),
    limits: retainedDirectory
      ? { maxBytes: 16384, maxFileBytes: 16384 }
      : { maxBytes: 4096, maxFileBytes: 4096 },
  });
  using reads = vi.spyOn(NodeFSP, "readdir");
  const capture = store.capture({
    sourcePath: test.workspace,
    operationId: "generated",
    ownerBinding: "fixture-owner",
  });
  if (kind === "ignored" || retainedDirectory) {
    const snapshot = await capture;
    expect(snapshot.entries.some((entry) => entry.path.startsWith(`${relative}/`))).toBe(
      retainedDirectory,
    );
    expect(reads.mock.calls.some(([name]) => name === directory)).toBe(retainedDirectory);
    // Unknown metadata in an excluded tree must not be recursively inspected.
    if (!retainedDirectory && HostProcess.Platform.defaultValue() === "darwin")
      await execute("/usr/bin/xattr", ["-sw", "com.example.user-note", "retained elsewhere", file]);
    await store.trialRestore(snapshot.id);
    await store.suspend(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
      guard: async () => {},
    });
    await store.restore(snapshot.id, { destinationPath: test.workspace });
    if (retainedDirectory) {
      expect(await NodeFSP.readFile(file, "utf8")).toBe("x".repeat(8192));
      if (protectedParent)
        expect(
          await NodeFSP.readFile(NodePath.join(test.workspace, "tmp/build/notes.txt"), "utf8"),
        ).toBe("user notes");
    } else await expect(NodeFSP.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes/private"), "utf8")).toBe(
      "ignored note\n",
    );
  } else {
    await expect(capture).rejects.toThrow(
      `Workspace needs review: a file exceeds the preservation limit (${JSON.stringify(file)})`,
    );
    expect(await NodeFSP.readFile(file, "utf8")).toBe("x".repeat(8192));
  }
});

it.each([
  { name: "unsafe filename", relative: "unsafe\nname", limits: {} },
  { name: "file size", relative: "oversized", limits: { maxFileBytes: 32 } },
  { name: "workspace size", relative: "oversized", limits: { maxBytes: 32 } },
])("reports the offending path for $name", async ({ relative, limits }) => {
  await using test = await fixture();
  const path = NodePath.join(test.workspace, relative);
  await NodeFSP.writeFile(path, "a".repeat(64));
  const store = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "bounded"),
    limits,
  });
  await expect(
    store.capture({
      sourcePath: test.workspace,
      operationId: "review",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow("Workspace needs review:");
  // The aggregate bound is crossed by binary after the earlier sorted entries.
  const offending = limits.maxBytes ? NodePath.join(test.workspace, "binary") : path;
  await expect(
    store.capture({
      sourcePath: test.workspace,
      operationId: "review-again",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow(JSON.stringify(offending));
  expect(await NodeFSP.readFile(path, "utf8")).toBe("a".repeat(64));
});

it.each([
  "generated",
  "index-only",
  "HEAD-only",
  "newline-index",
  "gitlink",
  "newline-gitlink",
] as const)("reports unsafe tracked filenames (%s)", async (kind) => {
  await using test = await fixture();
  if (kind === "generated") {
    await NodeFSP.appendFile(NodePath.join(test.workspace, ".gitignore"), "node_modules/\n");
    await NodeFSP.mkdir(NodePath.join(test.workspace, "node_modules"));
  }
  const rawPath = kind.startsWith("newline-")
    ? Buffer.from("z/unsafe\nname")
    : Buffer.concat([Buffer.from("z/"), Buffer.from([255])]);
  const blob = await git(test.workspace, "rev-parse", ":tracked.txt");
  const updateIndex = (input: Buffer) =>
    new Promise<void>((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        "git",
        ["-c", "core.hooksPath=/dev/null", "update-index", "-z", "--index-info"],
        { cwd: test.workspace },
        (error) => (error ? reject(error) : resolve()),
      );
      child.stdin!.end(input);
    });
  const mode = kind.endsWith("gitlink") ? "160000" : "100644";
  const object = kind.endsWith("gitlink") ? test.head : blob;
  await updateIndex(Buffer.concat([Buffer.from(`${mode} ${object}\t`), rawPath, Buffer.from([0])]));
  if (kind === "HEAD-only") {
    await git(test.workspace, "commit", "-m", "tracked raw name");
    await updateIndex(
      Buffer.concat([Buffer.from(`0 ${"0".repeat(blob.length)}\t`), rawPath, Buffer.from([0])]),
    );
  }
  await expect(
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "tracked-name",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow(
    `Workspace needs review: ${
      kind.startsWith("newline-")
        ? "a filename cannot be represented safely"
        : `${kind === "generated" ? "a tracked filename" : "a filename"} is not UTF-8 (name bytes: ${rawPath.toString("hex")})`
    } (${JSON.stringify(NodePath.join(test.workspace, rawPath.toString("utf8")))})`,
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});

it("batches retained metadata by argument bytes", async () => {
  await using test = await fixture();
  await NodeFSP.appendFile(NodePath.join(test.workspace, ".gitignore"), "node_modules/\n");
  await NodeFSP.mkdir(NodePath.join(test.workspace, "node_modules"));
  const retained = NodePath.join(test.workspace, "retained");
  await NodeFSP.mkdir(retained);
  // Avoid ext4 directory-index metadata in this batching fixture.
  for (let group = 0; group < 20; group++)
    await NodeFSP.mkdir(NodePath.join(retained, `group-${group}`));
  for (let index = 0; index < 500; index++)
    await NodeFSP.writeFile(NodePath.join(retained, `group-${index % 20}`, `file-${index}`), "x");
  using commands = vi.spyOn(NodeChildProcess, "execFile");
  await test.store.capture({
    sourcePath: test.workspace,
    operationId: "metadata-batch",
    ownerBinding: "fixture-owner",
  });
  const utility = HostProcess.Platform.defaultValue() === "darwin" ? "/usr/bin/xattr" : "getfattr";
  const inspections = commands.mock.calls.filter(
    ([program, args]) =>
      program === utility &&
      Array.isArray(args) &&
      args.filter(
        (name) =>
          typeof name === "string" &&
          (name === test.workspace || name.startsWith(`${test.workspace}/`)),
      ).length > 1,
  );
  // Two metadata checks for each before, captured and final comparison inventory.
  expect(inspections).toHaveLength(6);
});

it("reports the private index path and unsupported extension without removing source", async () => {
  await using test = await fixture();
  await git(test.workspace, "update-index", "--untracked-cache");
  const indexPath = NodePath.join(
    await git(test.workspace, "rev-parse", "--absolute-git-dir"),
    "index",
  );
  await expect(
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "index-extension",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow(
    `Workspace needs review: the Git index has unsupported extensions: UNTR (${JSON.stringify(indexPath)})`,
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});

it("refuses complete hardlink groups in private Git metadata before hashing workspace content", async () => {
  await using test = await fixture();
  const { gitDirectory } = await test.store.inspectSource(test.workspace);
  await NodeFSP.unlink(NodePath.join(gitDirectory, "ORIG_HEAD"));
  await NodeFSP.link(NodePath.join(gitDirectory, "HEAD"), NodePath.join(gitDirectory, "ORIG_HEAD"));
  using reads = vi.spyOn(NodeFSP, "open");
  await expect(
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "private-links",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow();
  expect(
    reads.mock.calls.filter(
      ([path]) =>
        typeof path === "string" &&
        path.startsWith(`${test.workspace}/`) &&
        !path.endsWith("/.git"),
    ),
  ).toEqual([]);
});

it.each(["payload", "journal"])("refuses hardlinked private snapshot %s files", async (kind) => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "private-links",
    ownerBinding: "fixture-owner",
  });
  const directory = NodePath.join(test.root, "saved", snapshot.id);
  const entry = snapshot.entries.find((entry) => entry.path === "tracked.txt");
  if (entry?.kind !== "file") throw new Error("fixture file missing");
  const path =
    kind === "journal"
      ? NodePath.join(directory, "journal.json")
      : NodePath.join(directory, "objects", `${entry.hash}.gz`);
  await NodeFSP.link(path, NodePath.join(NodePath.dirname(path), "private-alias"));
  await expect(test.store.verify(snapshot.id)).rejects.toThrow();
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});

it.each([1, 2])(
  "roundtrips an unignored pnpm-style internal hardlink group with %i installed aliases",
  async (aliases) => {
    await using test = await fixture();
    const installed = "node_modules/.pnpm/package/node_modules/package";
    await NodeFSP.mkdir(NodePath.join(test.workspace, installed), { recursive: true });
    const paths = [
      "tracked.txt",
      ...Array.from({ length: aliases }, (_, index) => `${installed}/source-${index}.js`),
    ];
    for (const path of paths.slice(1))
      await NodeFSP.link(
        NodePath.join(test.workspace, paths[0]!),
        NodePath.join(test.workspace, path),
      );
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "internal-links",
      ownerBinding: "fixture-owner",
    });
    expect(snapshot.version).toBe(3);
    const members = snapshot.entries.filter((entry) => paths.includes(entry.path));
    expect(members).toHaveLength(paths.length);
    expect(snapshot).toMatchObject({
      hardlinks: members.slice(1).map((entry) => ({ path: entry.path, target: members[0]!.path })),
    });

    // Inspect the actual trial checkout before Git removes it.
    const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
    const original = native.execFile;
    let trials = 0;
    using _trial = vi.spyOn(NodeChildProcess, "execFile").mockImplementation(((
      ...parameters: Parameters<typeof NodeChildProcess.execFile>
    ) => {
      const [program, args] = parameters;
      if (program === "git" && args?.includes("worktree") && args.includes("remove")) {
        const trialPath = args.at(-1)!;
        const stats = paths.map((path) => NodeFS.statSync(NodePath.join(trialPath, path)));
        expect(new Set(stats.map((stat) => `${stat.dev}:${stat.ino}`)).size).toBe(1);
        expect(stats[0]!.nlink).toBe(paths.length);
        trials++;
      }
      return original(...parameters);
    }) as typeof NodeChildProcess.execFile);
    await test.store.trialRestore(snapshot.id);
    expect(trials).toBe(1);
    // This spy also owns fixture metadata normalization through suspend and restore.
    _trial.mockImplementation(original);
    await test.store.suspend(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
      guard: async () => {},
    });
    await test.store.restore(snapshot.id, { destinationPath: test.workspace });
    const stats = await Promise.all(
      paths.map((path) => NodeFSP.stat(NodePath.join(test.workspace, path))),
    );
    expect(new Set(stats.map((stat) => `${stat.dev}:${stat.ino}`)).size).toBe(1);
    expect(stats[0]!.nlink).toBe(paths.length);
    for (const path of paths)
      expect(await NodeFSP.readFile(NodePath.join(test.workspace, path), "utf8")).toBe(
        "unstaged\n",
      );
    expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
    expect(await git(test.workspace, "show", "HEAD:tracked.txt")).toBe("base");
    await NodeFSP.writeFile(NodePath.join(test.workspace, paths[1]!), "shared edit\n");
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, paths[0]!), "utf8")).toBe(
      "shared edit\n",
    );
  },
);

it("accounts for a pruned dependency alias and still refuses an outside link", async () => {
  await using test = await fixture();
  const tracked = NodePath.join(test.workspace, "tracked.txt");
  const omitted = NodePath.join(test.workspace, "node_modules", ".pnpm", "local-package");
  const outside = NodePath.join(test.root, "outside");
  await NodeFSP.appendFile(NodePath.join(test.workspace, ".gitignore"), "node_modules/\n");
  await NodeFSP.mkdir(omitted, { recursive: true });
  await NodeFSP.link(tracked, NodePath.join(omitted, "alias"));
  await NodeFSP.link(tracked, outside);
  const capture = () =>
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "dependency-hardlinks",
      ownerBinding: "fixture-owner",
    });
  await expect(capture()).rejects.toThrow("hardlinked files extend outside the retained workspace");
  expect(await NodeFSP.readFile(outside, "utf8")).toBe("unstaged\n");
  await NodeFSP.unlink(outside);
  const snapshot = await capture();
  expect(snapshot.hardlinks).toBeUndefined();
  expect(snapshot.entries.some((entry) => entry.path.startsWith("node_modules"))).toBe(false);
  await test.store.trialRestore(snapshot.id);
  const quarantineParent = NodePath.join(test.root, "quarantine");
  const journal = await test.store.isolate(snapshot.id, { quarantineParent });
  await test.store.prepareRemoval(snapshot.id);
  const isolatedInstall = NodePath.join(journal.isolatedPath!, "node_modules", ".pnpm");
  await NodeFSP.rename(isolatedInstall, outside);
  await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow("changed before removal");
  expect(await NodeFSP.readFile(NodePath.join(outside, "local-package", "alias"), "utf8")).toBe(
    "unstaged\n",
  );
  await NodeFSP.rename(outside, isolatedInstall);
  expect((await test.store.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
  await test.store.suspend(snapshot.id, {
    quarantineParent,
    guard: async () => {},
  });
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  expect(await NodeFSP.readFile(tracked, "utf8")).toBe("unstaged\n");
  expect((await NodeFSP.stat(tracked)).nlink).toBe(1);
  expect(NodeFS.existsSync(omitted)).toBe(false);
});

it.each(["external", "split"])(
  "refuses a late %s hardlink graph change before source removal",
  async (change) => {
    await using test = await fixture();
    await NodeFSP.link(
      NodePath.join(test.workspace, "tracked.txt"),
      NodePath.join(test.workspace, "notes", "installed"),
    );
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "late-links",
      ownerBinding: "fixture-owner",
    });
    await test.store.trialRestore(snapshot.id);
    const journal = await test.store.isolate(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
    });
    await test.store.prepareRemoval(snapshot.id);
    const tracked = NodePath.join(journal.isolatedPath!, "tracked.txt");
    const alias = NodePath.join(journal.isolatedPath!, "notes", "installed");
    if (change === "external") await NodeFSP.link(tracked, NodePath.join(test.root, "external"));
    else {
      const bytes = await NodeFSP.readFile(alias);
      const mode = (await NodeFSP.stat(alias)).mode & 0o777;
      await NodeFSP.unlink(alias);
      await NodeFSP.writeFile(alias, bytes, { mode });
    }
    await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow();
    expect(await NodeFSP.readFile(tracked, "utf8")).toBe("unstaged\n");
    expect(await NodeFSP.readFile(alias, "utf8")).toBe("unstaged\n");
    expect((await test.store.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
  },
);

it("shares the saved metadata byte limit across attributes, hidden paths, and hardlinks", async () => {
  await using test = await scratchFixture();
  const snapshot = await test.capture();
  const manifest = NodePath.join(test.storeRoot, snapshot.id, "manifest.json");
  // At the root, each attribute contributes just its name and decoded value.
  // Together these 64 records fill the 4 MiB limit exactly.
  const attributes = Array.from({ length: 64 }, (_, index) => {
    const name = `com.apple.metadata:fixture${index}`;
    return { path: "", name, hex: "00".repeat(64 * 1024 - Buffer.byteLength(name)) };
  });
  const hiddenPaths = ["empty"];
  const hardlinks = [{ path: "private", target: "alias" }];
  const writeManifest = () =>
    NodeFSP.writeFile(
      manifest,
      JSON.stringify({ ...snapshot, attributes, hiddenPaths, hardlinks }),
    );

  await writeManifest();
  await expect(test.store.read(snapshot.id)).rejects.toThrow(
    "the saved filesystem flags are invalid",
  );

  const first = attributes[0]!;
  first.hex = first.hex.slice(Buffer.byteLength("empty") * 2);
  await writeManifest();
  await expect(test.store.read(snapshot.id)).rejects.toThrow(
    "the saved hardlinks exceed the metadata byte limit",
  );

  first.hex = first.hex.slice((Buffer.byteLength("private") + Buffer.byteLength("alias")) * 2);
  await writeManifest();
  await expect(test.store.read(snapshot.id)).resolves.toMatchObject({ hiddenPaths, hardlinks });
});

it("rejects hardlink metadata on version 2 snapshots", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "legacy-links",
    ownerBinding: "fixture-owner",
  });
  expect(snapshot.version).toBe(2);
  const manifest = NodePath.join(test.root, "saved", snapshot.id, "manifest.json");
  for (const hardlinks of [[], [{ path: "tracked.txt", target: "notes/private" }]]) {
    await NodeFSP.writeFile(manifest, JSON.stringify({ ...snapshot, hardlinks }));
    await expect(test.store.read(snapshot.id)).rejects.toThrow();
  }
});

it("validates version 3 hardlink targets and matching file records", async () => {
  await using test = await fixture();
  await NodeFSP.writeFile(NodePath.join(test.workspace, "notes", "private"), "unstaged\n");
  await NodeFSP.chmod(NodePath.join(test.workspace, "notes", "private"), 0o751);
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "link-manifest",
    ownerBinding: "fixture-owner",
  });
  const hardlinks = [{ path: "tracked.txt", target: "notes/private" }];
  const valid = { ...snapshot, version: 3, hardlinks };
  const manifest = NodePath.join(test.root, "saved", snapshot.id, "manifest.json");
  await NodeFSP.writeFile(manifest, JSON.stringify(valid));
  await expect(test.store.read(snapshot.id)).resolves.toMatchObject({ version: 3, hardlinks });
  const malformed = [
    null,
    [{ path: "tracked.txt", target: "missing" }],
    [{ path: "tracked.txt", target: "empty" }],
    [{ path: "tracked.txt", target: "link" }],
    [{ path: "tracked.txt", target: "tracked.txt" }],
    [{ path: "../escape", target: "notes/private" }],
    [{ path: "tracked.txt", target: "/outside" }],
    [...hardlinks, ...hardlinks],
    [{ path: "notes/private", target: "tracked.txt" }],
    [...hardlinks, { path: "staged-add", target: "tracked.txt" }],
    [{ path: "binary", target: "notes/private" }],
  ];
  for (const links of malformed) {
    await NodeFSP.writeFile(manifest, JSON.stringify({ ...valid, hardlinks: links }));
    await expect(test.store.read(snapshot.id)).rejects.toThrow();
  }
  for (const field of [{ mode: 0o600 }, { size: 999 }, { hash: "a".repeat(64) }]) {
    await NodeFSP.writeFile(
      manifest,
      JSON.stringify({
        ...valid,
        entries: snapshot.entries.map((entry) =>
          entry.path === "tracked.txt" ? { ...entry, ...field } : entry,
        ),
      }),
    );
    await expect(test.store.read(snapshot.id)).rejects.toThrow();
  }
});

it("retains a complete snapshot after a durable removal-boundary interruption and refuses occupied restoration", async () => {
  await using test = await fixture();
  const store = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "interrupted"),
    onBoundary: async (phase) => {
      if (phase === "removing") throw new Error("simulated stop");
    },
  });
  const snapshot = await store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await store.trialRestore(snapshot.id);
  const isolated = await store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await expect(store.removeIsolated(snapshot.id)).rejects.toThrow("simulated stop");
  expect((await store.readJournal(snapshot.id)).phase).toBe("removing");
  await store.verify(snapshot.id);
  expect(await NodeFSP.readFile(NodePath.join(isolated.isolatedPath!, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});

it("blocks corruption and occupied paths and discards only the exact saved artifacts without restoration", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    snapshotId: "discard",
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await NodeFSP.mkdir(test.workspace);
  await NodeFSP.writeFile(NodePath.join(test.workspace, "external"), "occupied");
  await expect(
    test.store.restore(snapshot.id, { destinationPath: test.workspace }),
  ).rejects.toThrow("occupied");
  let committed = false;
  await test.store.discard(snapshot.id, {
    commit: async () => {
      committed = true;
    },
  });
  expect(committed).toBe(true);
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("discarded");
  await expect(test.store.read(snapshot.id)).rejects.toThrow("deliberately discarded");
  await expect(
    NodeFSP.lstat(NodePath.join(test.root, "saved", snapshot.id, "objects")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "external"), "utf8")).toBe(
    "occupied",
  );
  expect(await git(test.repository, "rev-parse", "refs/heads/task")).toBe(test.head);
});

it("round-trips only empty or absent uninitialized gitlinks without requiring external commit objects", async () => {
  await using test = await fixture();
  const externalCommit = "1234567890123456789012345678901234567890";
  await git(
    test.workspace,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${externalCommit},uninitialized`,
  );
  await git(
    test.workspace,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${externalCommit},absent-submodule`,
  );
  await NodeFSP.mkdir(NodePath.join(test.workspace, "uninitialized"));
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  expect(await git(test.workspace, "ls-files", "--stage", "uninitialized")).toBe(
    `160000 ${externalCommit} 0\tuninitialized`,
  );
  expect(await NodeFSP.readdir(NodePath.join(test.workspace, "uninitialized"))).toEqual([]);
  await expect(
    NodeFSP.lstat(NodePath.join(test.workspace, "absent-submodule")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("suspends with an empty legacy stage and keeps stages containing files or owned by a build", async () => {
  await using test = await fixture();
  const gitDirectory = NodePath.join(test.repository, ".git", "worktrees", "workspace");
  const legacy = NodePath.join(gitDirectory, "t3-build-stage-aBc123");
  const note = NodePath.join(legacy, "note");
  const capture = () =>
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "legacy-stage",
      ownerBinding: "fixture-owner",
    });
  const startOutsideProcess = (label: string, args: readonly string[]) => {
    const child = NodeChildProcess.spawn(process.execPath, args, {
      cwd: test.root,
      stdio: ["pipe", "ignore", "inherit", "ipc"],
      env: {
        ...process.env,
        SUSPENSION_FIXTURE_STAGE: legacy,
        SUSPENSION_FIXTURE_VITE: import.meta.resolve("vite-plus"),
      },
    });
    const ready = new Promise<void>((resolve, reject) => {
      child.once("message", (message) => {
        if (message === "ready") resolve();
        else reject(new Error(`${label} sent an unexpected message`));
      });
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        reject(new Error(`${label} exited before it was ready (${signal ?? code})`)),
      );
    });
    const exited = new Promise((resolve) => child.once("close", resolve));
    const stop = async () => {
      // The fixture has no state to flush. Native compiler or dev-server
      // handles must not keep the test worker alive after the test finishes.
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    };
    onTestFinished(stop);
    return { child, ready, [Symbol.asyncDispose]: stop };
  };
  await using unrelated = startOutsideProcess("unrelated Node fixture", [
    "--input-type=module",
    "-e",
    'process.send("ready"); process.stdin.resume();',
  ]);
  await unrelated.ready;
  const resolveVite = NodeModule.createRequire(import.meta.resolve("vite-plus"));
  const viteCli = NodePath.resolve(NodePath.dirname(resolveVite.resolve("vite")), "../bin/vite.js");
  const devConfig = NodePath.join(test.root, "vite.config.mjs");
  await NodeFSP.writeFile(
    devConfig,
    `export default {
      plugins: [{
        name: "report-fixture-ready",
        configureServer(server) {
          server.httpServer.once("listening", () => process.send("ready"));
        },
      }],
    };`,
  );
  await using dev = startOutsideProcess("Vite development server", [
    viteCli,
    "--config",
    devConfig,
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--strictPort",
  ]);
  await dev.ready;
  // Only considering worktree-relative argv or cwd would miss this actual
  // Vite runtime that holds the empty stage while doing no work in the checkout.
  const builder = startOutsideProcess("programmatic Vite build", [
    "--input-type=module",
    "-e",
    `
      import { mkdirSync } from "node:fs";
      const { resolveConfig } = await import(process.env.SUSPENSION_FIXTURE_VITE);
      await resolveConfig({ configFile: false, logLevel: "silent" }, "build");
      mkdirSync(process.env.SUSPENSION_FIXTURE_STAGE, { mode: 0o700 });
      process.send("ready");
      process.stdin.resume();
    `,
  ]);
  const native = await vi.importActual<typeof NodeChildProcess>("node:child_process");
  using _processes = vi.spyOn(NodeChildProcess, "execFile").mockImplementation(((
    ...parameters: Parameters<typeof NodeChildProcess.execFile>
  ) => {
    const [program, args, options, callback] = parameters;
    if (program === "/bin/ps" && args?.[0] === "-A" && typeof callback === "function") {
      const pids = [process.pid, unrelated.child.pid, dev.child.pid];
      const builderPid =
        builder.child.exitCode === null && builder.child.signalCode === null
          ? builder.child.pid
          : undefined;
      if (builderPid !== undefined) pids.push(builderPid);
      return native.execFile(
        program,
        ["-p", pids.filter(Boolean).join(","), ...args.slice(1)],
        { ...options, encoding: "buffer" },
        (error, stdout, stderr) => {
          if (error === null && builderPid !== undefined) {
            // Exercise Linux's runtime column on macOS with the real compiler
            // PID and mappings.
            const displayName = new RegExp(
              `^([ \\t]*${builderPid}[ \\t]+\\d+[ \\t]+(?:\\S+[ \\t]+){5})\\S+`,
              "mu",
            );
            stdout = Buffer.from(stdout.toString("utf8").replace(displayName, "$1node-MainThread"));
          }
          callback(error, stdout, stderr);
        },
      );
    }
    return native.execFile(...parameters);
  }) as typeof NodeChildProcess.execFile);
  {
    await using runningBuilder = builder;
    await runningBuilder.ready;
    await expect(capture()).rejects.toThrow("a running build process may still own");
    expect(NodeFS.existsSync(legacy)).toBe(true);
  }
  const active = createGeneratedBuildStage(test.workspace, "apps/web/dist")!;
  await expect(capture()).rejects.toThrow("unsupported private Git metadata");
  expect(NodeFS.existsSync(active.directory)).toBe(true);
  active.discard();
  await NodeFSP.writeFile(note, "keep this");
  await expect(capture()).rejects.toThrow("private build stage containing files");
  expect(await NodeFSP.readFile(note, "utf8")).toBe("keep this");
  await NodeFSP.unlink(note);

  const completed = createGeneratedBuildStage(test.workspace, "apps/web/dist")!;
  await NodeFSP.writeFile(NodePath.join(completed.directory, "index.html"), "generated");
  completed.publish(1);
  const snapshot = await capture();
  expect(snapshot.gitFiles.some((entry) => entry.path === NodePath.basename(legacy))).toBe(false);
  expect(snapshot.gitFiles.some((entry) => /\.publish(?:\.d)?$/u.test(entry.path))).toBe(true);
  await test.store.trialRestore(snapshot.id);
  await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await test.store.prepareRemoval(snapshot.id);
  await NodeFSP.writeFile(note, "late writer");
  await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow("changed before removal");
  expect(await NodeFSP.readFile(note, "utf8")).toBe("late writer");
  await NodeFSP.unlink(note);
  expect((await test.store.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  expect(NodeFS.existsSync(legacy)).toBe(false);
  expect(unrelated.child).toMatchObject({ exitCode: null, signalCode: null });
  expect(dev.child).toMatchObject({ exitCode: null, signalCode: null });
});

it("keeps late-populated gitlink files and refuses worktree-local configuration", async () => {
  await using test = await fixture();
  const gitDirectory = NodePath.join(test.repository, ".git", "worktrees", "workspace");
  await NodeFSP.writeFile(
    NodePath.join(gitDirectory, "config.worktree"),
    "[core]\n  sparseCheckout = false\n",
  );
  await expect(
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "operation",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow("unsupported private Git metadata");
  await NodeFSP.unlink(NodePath.join(gitDirectory, "config.worktree"));
  await git(
    test.workspace,
    "update-index",
    "--add",
    "--cacheinfo",
    "160000,1234567890123456789012345678901234567890,uninitialized",
  );
  await NodeFSP.mkdir(NodePath.join(test.workspace, "uninitialized"));
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  const isolated = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await NodeFSP.writeFile(
    NodePath.join(isolated.isolatedPath!, "uninitialized", "note"),
    "late note",
  );
  await expect(test.store.removeIsolated(snapshot.id)).rejects.toThrow("populated submodule");
  expect(
    await NodeFSP.readFile(NodePath.join(isolated.isolatedPath!, "uninitialized", "note"), "utf8"),
  ).toBe("late note");
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("isolated");
});

it("preserves known private Git metadata and pins fetched recovery commits through GC", async () => {
  await using test = await fixture();
  const gitDirectory = NodePath.join(test.repository, ".git", "worktrees", "workspace");
  const tree = await git(test.repository, "rev-parse", "HEAD^{tree}");
  const fetched = await git(
    test.repository,
    "commit-tree",
    tree,
    "-m",
    "recovery metadata fixture",
  );
  const originalLog = await NodeFSP.readFile(NodePath.join(gitDirectory, "logs", "HEAD"));
  const metadata = new Map([
    ["ORIG_HEAD", `${fetched}\n`],
    ["FETCH_HEAD", `${fetched}\t\tbranch 'fixture' of repository.example\n`],
    ["COMMIT_EDITMSG", "unfinished local message\n"],
    ["t3-dependency-activity.json", '{"version":1,"usedAt":123}\n'],
  ]);
  for (const [name, contents] of metadata)
    await NodeFSP.writeFile(NodePath.join(gitDirectory, name), contents);
  await NodeFSP.mkdir(NodePath.join(gitDirectory, "refs"), { recursive: true });
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await git(test.repository, "reflog", "expire", "--expire=now", "--all");
  await git(test.repository, "gc", "--prune=now");
  expect(await git(test.repository, "cat-file", "-t", fetched)).toBe("commit");
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  const restoredDirectory = await git(test.workspace, "rev-parse", "--absolute-git-dir");
  for (const [name, contents] of metadata)
    expect(await NodeFSP.readFile(NodePath.join(restoredDirectory, name), "utf8")).toBe(contents);
  expect(await NodeFSP.readFile(NodePath.join(restoredDirectory, "logs", "HEAD"))).toEqual(
    originalLog,
  );
  expect(await NodeFSP.readdir(NodePath.join(restoredDirectory, "refs"))).toEqual([]);
});

it("preserves AUTO_MERGE tree closure and MERGE_RR bytes through suspension, GC, and restore", async () => {
  await using test = await fixture();
  const gitDirectory = await git(test.workspace, "rev-parse", "--absolute-git-dir");
  const content = NodePath.join(test.root, "merge-result");
  await NodeFSP.writeFile(content, "uncommitted auto-merge result\n");
  const blob = await git(test.repository, "hash-object", "-w", content);
  const index = NodePath.join(test.root, "merge-index");
  const mergeGit = async (...args: ReadonlyArray<string>) =>
    (
      await execute("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: test.repository,
        env: { ...process.env, GIT_INDEX_FILE: index },
      })
    ).stdout.trim();
  await mergeGit("read-tree", "--empty");
  await mergeGit("update-index", "--add", "--cacheinfo", `100644,${blob},nested/merged.txt`);
  const tree = await mergeGit("write-tree");
  const mergeRr = Buffer.from(`${blob}\tconflicted-file\0`);
  await NodeFSP.writeFile(NodePath.join(gitDirectory, "AUTO_MERGE"), `${tree}\n`, { mode: 0o640 });
  await NodeFSP.writeFile(NodePath.join(gitDirectory, "MERGE_RR"), mergeRr, { mode: 0o600 });
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  expect(snapshot.gitRefs).toContainEqual({
    ref: expect.any(String),
    object: tree,
    type: "tree",
    source: "AUTO_MERGE",
  });
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await git(test.repository, "reflog", "expire", "--expire=now", "--all");
  await git(test.repository, "gc", "--prune=now");
  expect(await git(test.repository, "cat-file", "-t", tree)).toBe("tree");
  expect(await git(test.repository, "cat-file", "-p", `${tree}:nested/merged.txt`)).toBe(
    "uncommitted auto-merge result",
  );
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  const restored = await git(test.workspace, "rev-parse", "--absolute-git-dir");
  expect(await NodeFSP.readFile(NodePath.join(restored, "AUTO_MERGE"), "utf8")).toBe(`${tree}\n`);
  expect(await NodeFSP.readFile(NodePath.join(restored, "MERGE_RR"))).toEqual(mergeRr);
  expect((await NodeFSP.stat(NodePath.join(restored, "AUTO_MERGE"))).mode & 0o777).toBe(0o640);
  expect((await NodeFSP.stat(NodePath.join(restored, "MERGE_RR"))).mode & 0o777).toBe(0o600);
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  await test.store.finalizeRestore(snapshot.id);
});

it("keeps the source and private merge metadata when the AUTO_MERGE tree is missing", async () => {
  await using test = await fixture();
  const gitDirectory = await git(test.workspace, "rev-parse", "--absolute-git-dir");
  const missing = "1234567890123456789012345678901234567890";
  const mergeRr = Buffer.from([0, 255, 10, 0, 42]);
  await NodeFSP.writeFile(NodePath.join(gitDirectory, "AUTO_MERGE"), `${missing}\n`);
  await NodeFSP.writeFile(NodePath.join(gitDirectory, "MERGE_RR"), mergeRr);
  await expect(
    test.store.capture({
      sourcePath: test.workspace,
      operationId: "operation",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow("private Git recovery objects are missing or unsupported");
  expect(await NodeFSP.readFile(NodePath.join(gitDirectory, "AUTO_MERGE"), "utf8")).toBe(
    `${missing}\n`,
  );
  expect(await NodeFSP.readFile(NodePath.join(gitDirectory, "MERGE_RR"))).toEqual(mergeRr);
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  expect(await git(test.repository, "for-each-ref", "refs/lastcode/suspension/")).toBe("");
});

it("restores Git-backed base and staged bytes after actual source removal while preserving raw local work", async () => {
  await using test = await fixture();
  await NodeFSP.writeFile(NodePath.join(test.workspace, "staged-only"), "staged-only bytes\n");
  await git(test.workspace, "add", "staged-only");
  await NodeFSP.writeFile(NodePath.join(test.workspace, "untracked-note"), "untracked bytes\n");
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  const payloadPath = (path: string) => {
    const entry = snapshot.entries.find((entry) => entry.path === path);
    if (entry?.kind !== "file") throw new Error("fixture file missing");
    return NodePath.join(test.root, "saved", snapshot.id, "objects", `${entry.hash}.gz`);
  };
  await expect(NodeFSP.lstat(payloadPath(".gitignore"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(NodeFSP.lstat(payloadPath("staged-only"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await NodeFSP.lstat(payloadPath("tracked.txt"))).isFile()).toBe(true);
  expect((await NodeFSP.lstat(payloadPath("untracked-note"))).isFile()).toBe(true);
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  await git(test.repository, "branch", "-D", "task");
  await git(test.repository, "reflog", "expire", "--expire=now", "--all");
  await git(test.repository, "gc", "--prune=now");
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, ".gitignore"), "utf8")).toBe(
    "notes/\n",
  );
  expect(await git(test.workspace, "show", ":staged-only")).toBe("staged-only bytes");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "staged-only"), "utf8")).toBe(
    "staged-only bytes\n",
  );
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "untracked-note"), "utf8")).toBe(
    "untracked bytes\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes/private"), "utf8")).toBe(
    "ignored note\n",
  );
  expect(await NodeFSP.readlink(NodePath.join(test.workspace, "link"))).toBe("../outside");
  await test.store.finalizeRestore(snapshot.id);
});

it("keeps Git-backed sources when WIP payloads are missing or corrupt or a required Git blob is missing", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  const wip = snapshot.entries.find((entry) => entry.path === "tracked.txt");
  if (wip?.kind !== "file") throw new Error("fixture file missing");
  const payload = NodePath.join(test.root, "saved", snapshot.id, "objects", `${wip.hash}.gz`);
  const original = await NodeFSP.readFile(payload);
  await NodeFSP.writeFile(payload, "corrupt gzip");
  await expect(test.store.trialRestore(snapshot.id)).rejects.toThrow();
  await NodeFSP.unlink(payload);
  await expect(test.store.trialRestore(snapshot.id)).rejects.toMatchObject({ code: "ENOENT" });
  await NodeFSP.writeFile(payload, original, { mode: 0o600 });
  const blob = await git(test.workspace, "rev-parse", ":.gitignore");
  await NodeFSP.unlink(
    NodePath.join(test.repository, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
  );
  await expect(test.store.trialRestore(snapshot.id)).rejects.toThrow();
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("verifying");
});

it("restores existing full-payload capsules without requiring a new manifest format", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  for (const entry of snapshot.entries) {
    if (entry.kind !== "file") continue;
    const payload = NodePath.join(test.root, "saved", snapshot.id, "objects", `${entry.hash}.gz`);
    try {
      await NodeFSP.lstat(payload);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await NodeFSP.writeFile(
        payload,
        NodeZlib.gzipSync(await NodeFSP.readFile(NodePath.join(test.workspace, entry.path))),
        { mode: 0o600 },
      );
    }
  }
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, ".gitignore"), "utf8")).toBe(
    "notes/\n",
  );
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  await test.store.finalizeRestore(snapshot.id);
});

it("preserves stale FETCH_HEAD bytes with already-missing history while pinning available fetched commits", async () => {
  await using test = await fixture();
  const gitDirectory = await git(test.workspace, "rev-parse", "--absolute-git-dir");
  const tree = await git(test.repository, "rev-parse", "HEAD^{tree}");
  const fetched = await git(
    test.repository,
    "commit-tree",
    tree,
    "-m",
    "available fetched history",
  );
  const missing = "1234567890123456789012345678901234567890";
  const fetchHead = `${missing}\tnot-for-merge\told branch of repository.example\n${fetched}\t\tcurrent branch of repository.example\n`;
  await NodeFSP.writeFile(NodePath.join(gitDirectory, "FETCH_HEAD"), fetchHead, { mode: 0o640 });
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  expect(snapshot.gitRefs.some((ref) => ref.object === fetched)).toBe(true);
  expect(snapshot.gitRefs.some((ref) => ref.object === missing)).toBe(false);
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  await git(test.repository, "reflog", "expire", "--expire=now", "--all");
  await git(test.repository, "gc", "--prune=now");
  expect(await git(test.repository, "cat-file", "-t", fetched)).toBe("commit");
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  const restored = await git(test.workspace, "rev-parse", "--absolute-git-dir");
  expect(await NodeFSP.readFile(NodePath.join(restored, "FETCH_HEAD"), "utf8")).toBe(fetchHead);
  expect((await NodeFSP.stat(NodePath.join(restored, "FETCH_HEAD"))).mode & 0o777).toBe(0o640);
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
  await test.store.finalizeRestore(snapshot.id);
});

it("preserves same-length unstaged edits through Git-backed capture, suspension, GC, and restore", async () => {
  await using test = await fixture();
  await NodeFSP.writeFile(NodePath.join(test.workspace, "tracked.txt"), "edited\n");
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  const edited = snapshot.entries.find((entry) => entry.path === "tracked.txt");
  if (edited?.kind !== "file") throw new Error("fixture file missing");
  expect(
    (
      await NodeFSP.lstat(
        NodePath.join(test.root, "saved", snapshot.id, "objects", `${edited.hash}.gz`),
      )
    ).isFile(),
  ).toBe(true);
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  await git(test.repository, "branch", "-D", "task");
  await git(test.repository, "reflog", "expire", "--expire=now", "--all");
  await git(test.repository, "gc", "--prune=now");
  await test.store.restore(snapshot.id, { destinationPath: test.workspace });
  expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "edited\n",
  );
  await test.store.finalizeRestore(snapshot.id);
});

it("survives an actual process death after removal intent is fsynced", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  const child = NodeChildProcess.fork(
    new URL("./__fixtures__/worktree-suspension-stop.ts", import.meta.url),
    [NodePath.join(test.root, "saved"), snapshot.id, NodePath.join(test.root, "quarantine")],
    { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  const closed = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("error", reject);
      child.once("exit", () => reject(new Error("fixture exited before durable boundary")));
    });
    child.kill("SIGKILL");
    await closed;
    expect((await test.store.readJournal(snapshot.id)).phase).toBe("removing");
    await test.store.verify(snapshot.id);
    expect(
      await NodeFSP.readFile(
        NodePath.join(test.root, "quarantine", snapshot.id, "notes", "private"),
        "utf8",
      ),
    ).toBe("ignored note\n");
    await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

it("refuses corrupt payloads and insufficient space while retaining the complete original", async () => {
  await using test = await fixture();
  const bounded = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "low-space"),
    limits: { reserveBytes: Number.MAX_SAFE_INTEGER },
  });
  await expect(
    bounded.capture({
      sourcePath: test.workspace,
      operationId: "operation",
      ownerBinding: "fixture-owner",
    }),
  ).rejects.toThrow("insufficient space");
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  const file = snapshot.entries.find((entry) => entry.kind === "file");
  if (file?.kind !== "file") throw new Error("fixture file missing");
  await NodeFSP.writeFile(
    NodePath.join(test.root, "saved", snapshot.id, "objects", `${file.hash}.gz`),
    "damaged",
  );
  await expect(test.store.trialRestore(snapshot.id)).rejects.toThrow();
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes", "private"), "utf8")).toBe(
    "ignored note\n",
  );
});

it("reconciles an interrupted intact removal back to the original path", async () => {
  await using test = await fixture();
  const stopped = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "saved"),
    onBoundary: async (phase) => {
      if (phase === "removing") throw new Error("interrupted");
    },
  });
  const snapshot = await stopped.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await stopped.trialRestore(snapshot.id);
  await stopped.isolate(snapshot.id, { quarantineParent: NodePath.join(test.root, "quarantine") });
  await expect(stopped.removeIsolated(snapshot.id)).rejects.toThrow("interrupted");
  expect((await test.store.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
  await test.store.keepOriginal(snapshot.id);
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("active");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "notes", "private"), "utf8")).toBe(
    "ignored note\n",
  );
});

it.each(["no links", "missing aliases", "incomplete group", "external link", "undeclared link"])(
  "resumes a positively owned partial restore only from saved byte prefixes: %s",
  async (links) => {
    await using test = await fixture();
    if (links !== "no links") {
      for (const name of ["installed", "second"])
        await NodeFSP.link(
          NodePath.join(test.workspace, "tracked.txt"),
          NodePath.join(test.workspace, "notes", name),
        );
    }
    const snapshot = await test.store.capture({
      sourcePath: test.workspace,
      operationId: "operation",
      ownerBinding: "fixture-owner",
    });
    await test.store.trialRestore(snapshot.id);
    await test.store.suspend(snapshot.id, {
      quarantineParent: NodePath.join(test.root, "quarantine"),
      guard: async () => {},
    });
    let restoringBoundaries = 0;
    const stopped = createWorktreeSuspensionStore({
      storeRoot: NodePath.join(test.root, "saved"),
      onBoundary: async (phase) => {
        if (phase === "restoring" && ++restoringBoundaries === 3)
          throw new Error("interrupted after owned checkout creation");
      },
    });
    await expect(
      stopped.stageRestore(snapshot.id, { destinationPath: test.workspace }),
    ).rejects.toThrow("owned checkout creation");
    const journal = await test.store.readJournal(snapshot.id);
    await NodeFSP.writeFile(NodePath.join(journal.restorePath!, "tracked.txt"), "uns", {
      mode: 0o600,
    });
    const partial = journal.restorePath!;
    const tracked = NodePath.join(partial, "tracked.txt");
    if (links === "incomplete group") {
      await NodeFSP.mkdir(NodePath.join(partial, "notes"), { recursive: true });
      await NodeFSP.link(tracked, NodePath.join(partial, "notes", "installed"));
    }
    if (links === "external link" || links === "undeclared link") {
      const unknown =
        links === "external link"
          ? NodePath.join(test.root, "external")
          : NodePath.join(partial, "binary");
      await NodeFSP.link(tracked, unknown);
      await expect(test.store.resumeRestore(snapshot.id)).rejects.toThrow();
      expect(await NodeFSP.readFile(tracked, "utf8")).toBe("uns");
      expect(await NodeFSP.readFile(unknown, "utf8")).toBe("uns");
      await expect(NodeFSP.lstat(test.workspace)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    const restored = await test.store.resumeRestore(snapshot.id);
    expect(restored.path).toBe(test.workspace);
    expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
      "unstaged\n",
    );
    expect(await git(test.workspace, "show", ":tracked.txt")).toBe("staged");
    if (links !== "no links") {
      const stats = await Promise.all(
        ["tracked.txt", "notes/installed", "notes/second"].map((path) =>
          NodeFSP.stat(NodePath.join(test.workspace, path)),
        ),
      );
      expect(new Set(stats.map((stat) => `${stat.dev}:${stat.ino}`)).size).toBe(1);
      expect(stats[0]!.nlink).toBe(3);
      expect(
        await NodeFSP.readFile(NodePath.join(test.workspace, "notes", "installed"), "utf8"),
      ).toBe("unstaged\n");
    }
    await test.store.finalizeRestore(snapshot.id);
  },
);

it("recovers an already-published restore and finishes an exact committed disposal after interruption", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "operation",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  await test.store.suspend(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
    guard: async () => {},
  });
  let restoringBoundaries = 0;
  const stopped = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "saved"),
    onBoundary: async (phase) => {
      if (phase === "restoring" && ++restoringBoundaries === 5)
        throw new Error("interrupted after publish");
    },
  });
  await expect(stopped.restore(snapshot.id, { destinationPath: test.workspace })).rejects.toThrow(
    "after publish",
  );
  await test.store.resumeRestore(snapshot.id);
  await test.store.finalizeRestore(snapshot.id);
  await test.store.beginDiscard(snapshot.id);
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("discard-intent");
  await test.store.verify(snapshot.id);
  const stoppedDiscard = createWorktreeSuspensionStore({
    storeRoot: NodePath.join(test.root, "saved"),
    onBoundary: async (phase) => {
      if (phase === "discarding") throw new Error("interrupted after consent");
    },
  });
  await expect(stoppedDiscard.commitDiscard(snapshot.id)).rejects.toThrow("after consent");
  await test.store.purgeDiscard(snapshot.id);
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("discarded");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});

it("refuses a closed late write after preparation and restores the same moved root with its new bytes", async () => {
  await using test = await fixture();
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "late-write",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  const journal = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await test.store.prepareRemoval(snapshot.id);
  await NodeFSP.writeFile(
    NodePath.join(journal.isolatedPath!, "tracked.txt"),
    "closed late write\n",
  );
  await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow("changed before removal");
  expect((await test.store.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
  expect(await NodeFSP.readFile(NodePath.join(test.workspace, "tracked.txt"), "utf8")).toBe(
    "closed late write\n",
  );
  expect((await test.store.readJournal(snapshot.id)).phase).toBe("ready");
});

it("privately retains build provenance bytes and rejects unknown Git metadata before removal", async () => {
  await using test = await fixture();
  const gitDirectory = (await test.store.inspectSource(test.workspace)).gitDirectory;
  const receipt = `t3-build-${"a".repeat(64)}.json`;
  const bytes = '{"version":1,"opaque":"retain without adopting provenance"}\n';
  await NodeFSP.writeFile(NodePath.join(gitDirectory, receipt), bytes);
  const snapshot = await test.store.capture({
    sourcePath: test.workspace,
    operationId: "build-provenance",
    ownerBinding: "fixture-owner",
  });
  await test.store.trialRestore(snapshot.id);
  const journal = await test.store.isolate(snapshot.id, {
    quarantineParent: NodePath.join(test.root, "quarantine"),
  });
  await test.store.prepareRemoval(snapshot.id);
  await NodeFSP.writeFile(
    NodePath.join(gitDirectory, "unknown-operation-journal"),
    "retain this too\n",
  );
  await expect(test.store.finishRemoval(snapshot.id)).rejects.toThrow("changed before removal");
  await NodeFSP.unlink(NodePath.join(gitDirectory, "unknown-operation-journal"));
  expect((await test.store.reconcileRemoval(snapshot.id)).status).toBe("original-kept");
  await test.store.keepOriginal(snapshot.id);
  const restoredPath = NodePath.join(test.root, "recovered-build-provenance");
  await test.store.restore(snapshot.id, { destinationPath: restoredPath });
  const restored = await test.store.inspectSource(restoredPath);
  expect(await NodeFSP.readFile(NodePath.join(restored.gitDirectory, receipt), "utf8")).toBe(bytes);
  expect(restored.sourceIdentity).not.toEqual(snapshot.sourceIdentity);
  expect(await NodeFSP.readFile(NodePath.join(journal.sourcePath!, "tracked.txt"), "utf8")).toBe(
    "unstaged\n",
  );
});
