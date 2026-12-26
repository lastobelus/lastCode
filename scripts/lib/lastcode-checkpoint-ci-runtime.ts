// oxlint-disable effecttsgo/node-builtin-import -- Probe the actual Node executable in the host environment.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { checkpointEnvironment } from "../lastcode-checkpoint-supervisor.mjs";
import { CHECKPOINT_TEST_TIMEOUT_FLOOR_MS } from "./lastcode-ci-workspace-test.ts";

export function checkpointCiNodeCommand(
  executable: string,
  version: string,
  toolingVersion: string,
  args: ReadonlyArray<string>,
): [command: string, args: ReadonlyArray<string>] {
  // Full CI runs from the checkpoint tooling revision, which can pin a different Node
  // from both the installed supervisor and the candidate under test.
  return version === toolingVersion
    ? [executable, args]
    : ["mise", ["exec", `node@${toolingVersion}`, "--", "node", ...args]];
}

export function probeCheckpointCiEnvironment(
  cwd: string,
  serviceNode: string,
  toolingManifest: string,
  source: NodeJS.ProcessEnv,
) {
  const toolingVersion: unknown = JSON.parse(toolingManifest).engines?.node;
  if (typeof toolingVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(toolingVersion)) {
    throw new Error("Checkpoint tooling must pin an exact Node version in package.json.");
  }
  const serviceEnv = checkpointEnvironment(source, undefined, serviceNode);
  const localBin = NodePath.join(cwd, "node_modules/.bin");
  const env = {
    ...serviceEnv,
    PATH: [localBin, serviceEnv.PATH].join(NodePath.delimiter),
    MISE_ACTIVATE_AGGRESSIVE: "1",
  };
  const service = NodeChildProcess.spawnSync(serviceNode, ["-p", "process.versions.node"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (service.status !== 0) {
    throw new Error(`Could not execute the checkpoint service Node at ${serviceNode}.`);
  }
  const version = service.stdout.trim();
  const [command, args] = checkpointCiNodeCommand(serviceNode, version, toolingVersion, [
    "-p",
    "JSON.stringify({ version: process.versions.node, env: process.env })",
  ]);
  const runtime = NodeChildProcess.spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (runtime.status !== 0) {
    throw new Error(
      `Could not start checkpoint Full CI's Node ${toolingVersion} from the service environment.`,
    );
  }
  const resolved = JSON.parse(runtime.stdout) as { version: string; env: NodeJS.ProcessEnv };
  if (resolved.version !== toolingVersion) {
    throw new Error(`Expected checkpoint Full CI Node ${toolingVersion}, got ${resolved.version}.`);
  }
  return {
    serviceVersion: version,
    toolingVersion,
    env: {
      ...resolved.env,
      PATH: [localBin, resolved.env.PATH].join(NodePath.delimiter),
      VITE_LASTCODE_CHECKPOINT_MIN_TEST_TIMEOUT_MS: String(CHECKPOINT_TEST_TIMEOUT_FLOOR_MS),
    },
  };
}
