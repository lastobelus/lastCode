// oxlint-disable effecttsgo/node-builtin-import -- Resolves the host executable for subprocess fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { assertSupportedNodeVersion, PROJECT_NODE_VERSION } from "./lib/lastcode-git.ts";

let fixtureNode: string | undefined;

function isSupportedNode(executable: string): boolean {
  const result = NodeChildProcess.spawnSync(executable, ["-p", "process.versions.node"], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (result.status !== 0) return false;
  try {
    assertSupportedNodeVersion(result.stdout.trim());
    return true;
  } catch {
    return false;
  }
}

export function fixtureNodeExecutable(): string {
  if (fixtureNode !== undefined) return fixtureNode;

  const pathDirectories = new Set(process.env.PATH?.split(NodePath.delimiter).filter(Boolean));
  for (const executable of [
    process.execPath,
    ...Array.from(pathDirectories, (directory) => NodePath.join(directory, "node")),
  ]) {
    if (isSupportedNode(executable)) {
      fixtureNode = executable;
      return fixtureNode;
    }
  }

  // The checkpoint service can inherit the previous Node and omit the global Vite+ launcher.
  const installation = NodeChildProcess.spawnSync(
    "mise",
    ["where", `node@${PROJECT_NODE_VERSION}`],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (installation.status === 0) {
    const directory = installation.stdout.trim();
    const executable = NodePath.join(directory, "bin", "node");
    if (NodePath.isAbsolute(directory) && isSupportedNode(executable)) {
      fixtureNode = executable;
      return fixtureNode;
    }
  }

  // Only global Vite+ implements `vp env`, so continue past any workspace-local `vp`.
  for (const directory of pathDirectories) {
    const result = NodeChildProcess.spawnSync(
      NodePath.join(directory, "vp"),
      ["env", "exec", "--node", PROJECT_NODE_VERSION, "node", "-p", "process.execPath"],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (result.status !== 0) continue;
    const executable = result.stdout.trim();
    if (NodePath.isAbsolute(executable) && isSupportedNode(executable)) {
      fixtureNode = executable;
      return fixtureNode;
    }
  }

  throw new Error(
    `LastCode CLI fixtures require Node ${PROJECT_NODE_VERSION}. Put it on PATH or make it available through mise or \`vp env\`.`,
  );
}
