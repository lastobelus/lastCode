// LastCode managed companion: lastcode-install-outcome

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { acquirePortableLock, PortableLockContentionError } from "./lastcode-lock.mjs";

export const INSTALL_OUTCOME_MANAGED_MARKER =
  "LastCode managed companion: lastcode-install-outcome";

const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const identityPattern = /^\d+:\d+$/u;
const birthtimePattern = /^\d+$/u;
const phases = ["pending", "failed-before-swap", "backend-failed", "healthy"];
export const INSTALL_LOCK_NAME = "install.lock";
export const BUILD_LOCK_NAME = "build.lock";
export const DEFAULT_APP_PATH = "/Applications/LastCode.app";
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

// Electron treats app.asar as a virtual directory. Recursive removal through
// its patched fs can open the archive, remove siblings, and fail with ENOTEMPTY.
const physicalFS = NodeProcess.versions.electron
  ? NodeModule.createRequire(import.meta.url)("original-fs")
  : NodeFS;

export function parseNightlyVersion(value) {
  const normalized = value.startsWith("v") ? value : `v${value}`;
  const match = /^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)(?:\.(\d+))?$/u.exec(normalized);
  if (!match) return undefined;
  const revision = Number(match[6] ?? 0);
  return {
    tag: normalized,
    nightlyTag: `v${match[1]}.${match[2]}.${match[3]}-nightly.${match[4]}.${match[5]}`,
    parts: [...match.slice(1, 6).map(Number), revision],
    revision,
  };
}

export function compareNightlyVersions(left, right) {
  const leftVersion = parseNightlyVersion(left);
  const rightVersion = parseNightlyVersion(right);
  if (!leftVersion || !rightVersion) throw new Error("Cannot compare invalid nightly versions.");
  for (let index = 0; index < leftVersion.parts.length; index += 1) {
    const difference = leftVersion.parts[index] - rightVersion.parts[index];
    if (difference !== 0) return difference;
  }
  return 0;
}

// The installed checkpoint consumes one slot even when its package is absent.
function recentCheckpoints(versions, installedVersion) {
  const current = installedVersion && parseNightlyVersion(installedVersion)?.nightlyTag;
  const checkpoints = [
    ...new Set(versions.map((version) => parseNightlyVersion(version).nightlyTag)),
  ].sort((left, right) => compareNightlyVersions(right, left));
  if (!current) return new Set(checkpoints.slice(0, 3));
  const previous = checkpoints.filter(
    (checkpoint) => compareNightlyVersions(checkpoint, current) < 0,
  );
  return new Set([current, ...previous.slice(0, 2)]);
}

export function readAppVersion(appPath) {
  const plist = NodePath.join(appPath, "Contents", "Info.plist");
  if (!physicalFS.lstatSync(plist, { throwIfNoEntry: false })?.isFile()) return undefined;
  const result = NodeChildProcess.spawnSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print:CFBundleShortVersionString", plist],
    { encoding: "utf8", timeout: 5_000 },
  );
  if (result.status !== 0 || !result.stdout.trim())
    throw new Error(`Could not read the LastCode version at ${appPath}.`);
  return result.stdout.trim();
}

export function bundleIdentity(path) {
  const stat = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
}

export function syncDirectory(path) {
  const fd = NodeFS.openSync(path, "r");
  try {
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

function writeRecord(path, value) {
  const temporary = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, `${JSON.stringify(value)}\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    NodeFS.renameSync(temporary, path);
    syncDirectory(NodePath.dirname(path));
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

function outcomeDirectory(updateDirectory) {
  return NodePath.join(updateDirectory, "install-outcomes");
}

function directoryEntries(directory) {
  try {
    return physicalFS.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// The desktop keeps its selected DMG in memory. Its helper records the same
// selection on disk so a separate builder can see it before pruning.
export function recordDesktopPackageSelection(updateDirectory, pid, outputDir) {
  const directory = NodePath.join(updateDirectory, "package-selections");
  const path = NodePath.join(directory, `${pid}.json`);
  if (outputDir) {
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeRecord(path, { outputDir });
  } else {
    NodeFS.rmSync(path, { force: true });
  }
}

function desktopPackageSelections(updateDirectory) {
  const directory = NodePath.join(updateDirectory, "package-selections");
  const selections = new Set();
  for (const entry of directoryEntries(directory)) {
    const pid = /^[1-9]\d*\.json$/u.test(entry.name) ? Number(entry.name.slice(0, -5)) : 0;
    if (!Number.isSafeInteger(pid) || !pid || !entry.isFile()) continue;
    const path = NodePath.join(directory, entry.name);
    try {
      NodeProcess.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") {
        NodeFS.rmSync(path, { force: true });
        continue;
      }
      if (error.code !== "EPERM") throw error;
    }
    const { outputDir } = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    selections.add(outputDir);
  }
  return selections;
}

function readOutcomes(updateDirectory, targetPath) {
  const directory = outcomeDirectory(updateDirectory);
  let entries;
  try {
    entries = NodeFS.readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .flatMap((entry) => {
      if (!entry.endsWith(".json")) return [];
      const id = entry.slice(0, -5);
      if (!idPattern.test(id)) return [];
      const path = NodePath.join(directory, entry);
      const record = JSON.parse(NodeFS.readFileSync(path, "utf8"));
      if (
        record?.schemaVersion !== 1 ||
        record.id !== id ||
        record.targetPath !== targetPath ||
        typeof record.version !== "string" ||
        typeof record.stateDir !== "string" ||
        !Number.isSafeInteger(record.startedAt) ||
        !Number.isSafeInteger(record.installerPid) ||
        !identityPattern.test(record.replacement) ||
        (record.replacementBirthtime !== undefined &&
          !birthtimePattern.test(record.replacementBirthtime)) ||
        (record.previous !== null && !identityPattern.test(record.previous)) ||
        (record.previousBirthtime !== undefined &&
          !birthtimePattern.test(record.previousBirthtime)) ||
        (record.previousVersion !== undefined && typeof record.previousVersion !== "string") ||
        !Array.isArray(record.priorBackups) ||
        !record.priorBackups.every(
          (backup) => idPattern.test(backup?.id) && identityPattern.test(backup?.identity),
        ) ||
        !phases.includes(record.phase)
      )
        return [];
      return [{ path, record }];
    })
    .toSorted((left, right) => right.record.startedAt - left.record.startedAt);
}

function protectRecoveryPackages(versions, outcomes, targetPath) {
  for (const { record } of outcomes) {
    if (record.phase === "healthy") continue;
    const backup = retainedBundlePath(targetPath, record.id);
    const staging = NodePath.join(
      NodePath.dirname(targetPath),
      `.LastCode.install-${record.installerPid}.app`,
    );
    if (
      !bundleIdentity(backup) &&
      (record.phase === "failed-before-swap" ||
        (!matchesRecordedDirectory(targetPath, record.replacement, record.replacementBirthtime) &&
          !matchesRecordedDirectory(staging, record.replacement, record.replacementBirthtime)))
    )
      continue;
    const previousVersion =
      record.previousVersion ??
      (matchesRecordedDirectory(backup, record.previous, record.previousBirthtime)
        ? readAppVersion(backup)
        : undefined) ??
      outcomes.find(({ record: prior }) => prior.replacement === record.previous)?.record.version;
    // An old unresolved swap may have lost its previous-version metadata.
    if (record.previous !== null && !previousVersion) return false;
    for (const version of [record.version, previousVersion]) {
      const exact = version && parseNightlyVersion(version)?.tag;
      if (exact) versions.add(exact);
    }
  }
  return true;
}

function localPackages(updateDirectory) {
  const root = NodePath.join(updateDirectory, "artifacts");
  if (!physicalFS.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return directoryEntries(root).flatMap((entry) => {
    if (!entry.isDirectory() || !parseNightlyVersion(entry.name) || !entry.name.startsWith("v"))
      return [];
    const directory = NodePath.join(root, entry.name);
    return directoryEntries(directory).flatMap((build) => {
      if (!build.isDirectory() || !/^[a-f0-9]{10}$/u.test(build.name)) return [];
      const path = NodePath.join(directory, build.name);
      const manifestPath = NodePath.join(path, "build-manifest.json");
      if (!physicalFS.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return [];
      const manifest = JSON.parse(physicalFS.readFileSync(manifestPath, "utf8"));
      const version = parseNightlyVersion(entry.name);
      const kind = version.revision === 0 ? "checkpoint" : "revision";
      if (
        manifest?.schemaVersion !== 1 ||
        manifest.checkpointTag !== `lastcode/${kind}/${entry.name}` ||
        !/^[a-f0-9]{40}$/u.test(manifest.lastCodeCommit) ||
        !manifest.lastCodeCommit.startsWith(build.name)
      )
        return [];
      const files = directoryEntries(path)
        .filter((file) => file.isFile())
        .map((file) => file.name);
      const hasArtifact = (extension) => {
        const names = files.filter((name) => name.endsWith(extension));
        if (names.length !== 1 || !Array.isArray(manifest.artifacts)) return false;
        const artifact = manifest.artifacts.find((value) => value?.path === names[0]);
        return (
          artifact &&
          /^[a-f0-9]{64}$/u.test(artifact.sha256) &&
          artifact.bytes > 0 &&
          physicalFS.statSync(NodePath.join(path, names[0])).size === artifact.bytes
        );
      };
      return [
        {
          version: entry.name,
          checkpoint: version.nightlyTag,
          path,
          directory,
          builtAt: typeof manifest.builtAt === "string" ? manifest.builtAt : "",
          complete:
            files.includes("SHA256SUMS") &&
            files.includes("nightly-mac.yml") &&
            hasArtifact(".dmg") &&
            hasArtifact(".zip"),
        },
      ];
    });
  });
}

async function pruneCheckpointPackages(packages, keep, exact, installedVersion, selected) {
  // A complete newer package is the next update candidate and must not
  // displace either rollback checkpoint.
  if (installedVersion) {
    const next = packages.find(
      ({ version, complete }) => complete && compareNightlyVersions(version, installedVersion) > 0,
    );
    if (next) keep.add(next.checkpoint);
  }
  for (const artifact of packages) {
    if (artifact.complete && keep.delete(artifact.checkpoint)) selected.add(artifact.path);
    if (artifact.complete && exact.delete(artifact.version)) selected.add(artifact.path);
  }

  const failures = [];
  for (const artifact of packages) {
    if (selected.has(artifact.path) || exact.has(artifact.version)) continue;
    try {
      // Keep the ownership record until removal finishes so a retry can find
      // this output after an interruption or a partially successful delete.
      const manifestName = "build-manifest.json";
      for (const entry of directoryEntries(artifact.path)) {
        if (entry.name !== manifestName) {
          await physicalFS.promises.rm(NodePath.join(artifact.path, entry.name), {
            force: true,
            recursive: true,
          });
        }
      }
      await physicalFS.promises.unlink(NodePath.join(artifact.path, manifestName));
      await physicalFS.promises.rmdir(artifact.path);
      try {
        await physicalFS.promises.rmdir(artifact.directory);
      } catch (error) {
        if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Could not prune local packages.");
}

async function pruneQuarantinedPackages(updateDirectory, exact) {
  const root = NodePath.join(updateDirectory, "artifacts");
  if (!physicalFS.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  const quarantines = directoryEntries(root)
    .flatMap((version) => {
      if (
        !version.isDirectory() ||
        !version.name.startsWith("v") ||
        !parseNightlyVersion(version.name)
      )
        return [];
      const directory = NodePath.join(root, version.name);
      return directoryEntries(directory).flatMap((entry) => {
        const match = /^[a-f0-9]{10}\.incomplete-(\d{4}-\d{2}-\d{2}T\d{9}Z)-[1-9]\d*$/u.exec(
          entry.name,
        );
        return entry.isDirectory() && match
          ? [
              {
                version: version.name,
                timestamp: match[1],
                path: NodePath.join(directory, entry.name),
              },
            ]
          : [];
      });
    })
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp));
  // Keep the newest quarantine for diagnosis and the latest from each exact
  // revision still needed by the installed app or an unfinished recovery.
  const protectedVersions = new Set(exact);
  for (const [index, quarantine] of quarantines.entries()) {
    const protectedVersion = protectedVersions.delete(quarantine.version);
    if (index === 0 || protectedVersion) continue;
    await physicalFS.promises.rm(quarantine.path, { recursive: true, force: true });
  }
}

export function retainedBundlePath(targetPath, id) {
  return NodePath.join(NodePath.dirname(targetPath), `.LastCode.retained-${id}.app`);
}

export function beginInstallOutcome(updateDirectory, prepared) {
  const { targetPath, staging, version } = prepared;
  const stagedStat = NodeFS.lstatSync(staging, { bigint: true, throwIfNoEntry: false });
  if (!stagedStat?.isDirectory()) throw new Error("The staged app is missing.");
  const previousStat = NodeFS.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (previousStat && !previousStat.isDirectory()) {
    throw new Error("The installed app is not a bundle directory.");
  }
  const previous = previousStat ? `${previousStat.dev}:${previousStat.ino}` : null;
  const directory = outcomeDirectory(updateDirectory);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  syncDirectory(updateDirectory);
  const id = NodeCrypto.randomUUID();
  const stateDir = NodePath.join(prepared.t3Home, "userdata");
  const priorBackups = readOutcomes(updateDirectory, targetPath).flatMap(({ record }) =>
    record.stateDir === stateDir &&
    record.previous !== null &&
    bundleIdentity(retainedBundlePath(targetPath, record.id)) === record.previous
      ? [{ id: record.id, identity: record.previous }]
      : [],
  );
  const path = NodePath.join(directory, `${id}.json`);
  const record = {
    schemaVersion: 1,
    id,
    targetPath,
    version,
    stateDir,
    startedAt: Date.now(),
    installerPid: process.pid,
    replacement: `${stagedStat.dev}:${stagedStat.ino}`,
    replacementBirthtime: stagedStat.birthtimeNs.toString(),
    previous,
    previousBirthtime: previousStat?.birthtimeNs.toString(),
    previousVersion: prepared.previousVersion,
    priorBackups,
    phase: "pending",
  };
  writeRecord(path, record);
  return { path, record };
}

export function markInstallFailure(outcome, error, replacementPublished) {
  const detail = error instanceof Error ? error.message : String(error);
  if (replacementPublished) {
    // The desktop may already have confirmed readiness while open was still returning.
    writeRecord(`${outcome.path}.launch-error`, { detail });
  } else {
    writeRecord(outcome.path, { ...outcome.record, phase: "failed-before-swap", detail });
  }
}

export function recoverRecordedSwap(updateDirectory, targetPath) {
  const outcomes = readOutcomes(updateDirectory, targetPath);
  if (outcomes.length === 0) return;
  if (NodeFS.existsSync(targetPath)) return null;
  for (const outcome of outcomes) {
    const { record } = outcome;
    const staging = NodePath.join(
      NodePath.dirname(targetPath),
      `.LastCode.install-${record.installerPid}.app`,
    );
    const beforePublication =
      record.phase === "failed-before-swap" ||
      (record.phase === "pending" && bundleIdentity(staging) === record.replacement);
    if (!beforePublication) return record.replacement;
    // A retry with no app at the target leaves the previous install's evidence in force.
    if (record.previous === null) continue;
    const backup = retainedBundlePath(targetPath, record.id);
    if (bundleIdentity(backup) !== record.previous) return record.previous;
    markInstallFailure(outcome, new Error("Interrupted before publishing the replacement."), false);
    NodeFS.renameSync(backup, targetPath);
    syncDirectory(NodePath.dirname(targetPath));
    console.log(`Restored ${targetPath} left aside by an interrupted install.`);
    try {
      if (bundleIdentity(staging) === record.replacement)
        NodeFS.rmSync(staging, { force: true, recursive: true });
    } catch (error) {
      console.error(
        `Warning: could not remove the interrupted install's staged app: ${error.message}`,
      );
    }
    return null;
  }
  // With recorded history, an unknown identity is insufficient for automatic restoration.
  return null;
}

export function readDesktopInstallOutcome(updateDirectory, targetPath, version, stateDir) {
  const identity = bundleIdentity(targetPath);
  if (identity === null) return null;
  const outcomes = readOutcomes(updateDirectory, targetPath).filter(
    ({ record }) => record.stateDir === stateDir,
  );
  const replacement = outcomes.find(
    ({ record }) =>
      record.version === version &&
      record.phase !== "failed-before-swap" &&
      matchesRecordedDirectory(targetPath, record.replacement, record.replacementBirthtime),
  );
  const outcome = replacement ?? outcomes.find(({ record }) => record.previous === identity);
  if (!outcome) return null;
  const launchFailed = NodeFS.existsSync(`${outcome.path}.launch-error`);
  const status =
    outcome.record.phase === "pending" && launchFailed ? "launch-failed" : outcome.record.phase;
  return { ...outcome, status, matchesReplacement: replacement !== undefined };
}

export function unrelatedApfsMountWarnings(stderr, bundlePaths, bundleDevice) {
  const lines = stderr.split("\n");
  for (let index = 0; index < lines.length; index += 3) {
    const mount = /^lsof: WARNING: can't stat\(\) apfs file system (\/[^\\\r\n]*)$/u.exec(
      lines[index],
    )?.[1];
    const device = /^      assuming "dev=([a-f\d]+)" from mount table$/u.exec(
      lines[index + 2] ?? "",
    )?.[1];
    if (
      !mount ||
      lines[index + 1] !== "      Output information may be incomplete." ||
      !device ||
      Number.parseInt(device, 16) === bundleDevice
    ) {
      return false;
    }
    const mountPath = NodePath.resolve(mount).toLowerCase();
    if (
      bundlePaths.some((path) => {
        const bundlePath = path.toLowerCase();
        return (
          bundlePath === mountPath ||
          bundlePath.startsWith(mountPath.endsWith("/") ? mountPath : `${mountPath}/`) ||
          mountPath.startsWith(`${bundlePath}/`)
        );
      })
    ) {
      return false;
    }
  }
  return true;
}

export function recordReplacementBackend(outcome, ready) {
  if (!outcome.matchesReplacement) return;
  const record = JSON.parse(NodeFS.readFileSync(outcome.path, "utf8"));
  if (
    record.id !== outcome.record.id ||
    record.phase === "failed-before-swap" ||
    !matchesRecordedDirectory(record.targetPath, record.replacement, record.replacementBirthtime)
  )
    return;
  if (record.phase !== "healthy") {
    const phase = ready ? "healthy" : "backend-failed";
    if (record.phase !== phase) writeRecord(outcome.path, { ...record, phase });
  }
}

function matchesRecordedDirectory(path, identity, birthtime) {
  const stat = physicalFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || identity === null) return false;
  if (birthtime !== undefined && stat.birthtimeNs.toString() !== birthtime) return false;
  if (`${stat.dev}:${stat.ino}` === identity) return true;
  // APFS can assign a different device number after remount. New records also
  // bind the directory's birth time; legacy records still require the full identity.
  return (
    birthtime !== undefined &&
    identity.split(":")[1] === stat.ino.toString() &&
    physicalFS.statSync(NodePath.dirname(path), { bigint: true }).dev === stat.dev
  );
}

export function processesReferenceBundle(processes, paths) {
  if (!processes.trim()) throw new Error("Could not inspect running processes for bundle use.");
  for (const line of processes.trimEnd().split("\n")) {
    if (!/^\s*\d+\s+\S/u.test(line)) throw new Error("Invalid process inspection output.");
    if (referencesBundle(line, paths)) {
      return true;
    }
  }
  return false;
}

function referencesBundle(command, paths) {
  return paths.some((path) => command.includes(`${path}/`) || command.trimEnd().endsWith(path));
}

async function retainedBundleInUse(path, { record, outcomePath }) {
  const paths = [path, physicalFS.realpathSync(path)];
  const formerPaths = [record.targetPath, physicalFS.realpathSync(record.targetPath)];
  const processes = await execFile("/bin/ps", ["-ww", "-axo", "pid=,lstart=,command="], {
    timeout: 10_000,
    env: { ...NodeProcess.env, LC_ALL: "C", TZ: "UTC" },
  });
  if (processes.stderr.trim()) throw new Error(processes.stderr.trim());
  if (!processes.stdout.trim())
    throw new Error("Could not inspect running processes for bundle use.");
  // The healthy outcome was written after the swap. A process dating to that
  // swap or earlier may still have the previous bundle's old path in argv.
  const confirmedAt = physicalFS.statSync(outcomePath).mtimeMs;
  for (const line of processes.stdout.trimEnd().split("\n")) {
    const match = /^\s*\d+\s+(\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(\S.*)$/u.exec(line);
    if (!match) throw new Error("Invalid process inspection output.");
    const [, started, command] = match;
    if (referencesBundle(command, paths)) return true;
    if (referencesBundle(command, formerPaths)) {
      const startedAt = Date.parse(`${started} UTC`);
      if (!Number.isFinite(startedAt) || startedAt <= confirmedAt) return true;
    }
  }
  const device = physicalFS.statSync(path).dev;
  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await execFile("/usr/sbin/lsof", ["-nP", "-Fpn", "+D", path], {
      timeout: 30_000,
    }));
  } catch (error) {
    if (error.code !== 1) throw error;
    ({ stdout, stderr } = error);
  }
  if (stderr.trim() && !unrelatedApfsMountWarnings(stderr.trim(), paths, device))
    throw new Error(stderr.trim());
  if (stdout && !/^p\d+$/mu.test(stdout)) throw new Error("Invalid bundle file inspection output.");
  return Boolean(stdout);
}

function retainedBundles(targetPath, outcomes, readVersion) {
  const unresolved = outcomes.filter(({ record }) => record.phase !== "healthy");
  const candidates = [];
  const failures = [];
  for (const { record, path: outcomePath } of outcomes) {
    if (record.phase !== "healthy") continue;
    const path = retainedBundlePath(targetPath, record.id);
    try {
      if (!matchesRecordedDirectory(path, record.previous, record.previousBirthtime)) continue;
      if (
        unresolved.some(({ record: pending }) =>
          matchesRecordedDirectory(path, pending.replacement, pending.replacementBirthtime),
        )
      )
        continue;
      const version = readVersion(path);
      // A known fragment has no usable bundle metadata and fills no rollback slot.
      const archive = NodePath.join(path, "Contents", "Resources", "app.asar");
      const complete =
        version && physicalFS.lstatSync(archive, { throwIfNoEntry: false })?.isFile();
      if (complete && !parseNightlyVersion(version)) continue;
      candidates.push({ path, record, outcomePath, version: complete ? version : undefined });
    } catch (error) {
      failures.push(error);
    }
  }
  candidates.sort((left, right) =>
    left.version && right.version
      ? compareNightlyVersions(right.version, left.version)
      : Number(Boolean(right.version)) - Number(Boolean(left.version)),
  );
  return { candidates, failures };
}

async function pruneRetainedBundles(candidates, keep, failures, isInUse) {
  for (const candidate of candidates) {
    const { path, record, version } = candidate;
    const checkpoint = version && parseNightlyVersion(version).nightlyTag;
    if (checkpoint && keep.delete(checkpoint)) continue;
    try {
      if (await isInUse(path, candidate)) continue;
      if (matchesRecordedDirectory(path, record.previous, record.previousBirthtime)) {
        await physicalFS.promises.rm(path, { recursive: true, force: true });
      }
    } catch (error) {
      failures.push(error);
    }
  }
}

// Call with both locks held so package publications and app swaps cannot
// change the combined retention window while it is being applied.
export async function pruneLocalArtifacts(updateDirectory, options = {}) {
  const {
    targetPath = DEFAULT_APP_PATH,
    installedVersion = readAppVersion(targetPath),
    builtPath,
    failedVersion,
    stateDir,
    readVersion = readAppVersion,
    isInUse = retainedBundleInUse,
  } = options;
  const identity = bundleIdentity(targetPath);
  if (!installedVersion && identity) return;
  const installed = installedVersion && parseNightlyVersion(installedVersion);
  const outcomes = readOutcomes(updateDirectory, targetPath);
  const current = outcomes.find(
    ({ record }) =>
      record.phase === "healthy" &&
      record.version === installedVersion &&
      matchesRecordedDirectory(targetPath, record.replacement, record.replacementBirthtime) &&
      (stateDir === undefined || record.stateDir === stateDir),
  )?.record;
  const { candidates, failures } = retainedBundles(
    targetPath,
    current ? outcomes.filter(({ record }) => record.stateDir === current.stateDir) : outcomes,
    readVersion,
  );
  const packages = localPackages(updateDirectory).sort(
    (left, right) =>
      compareNightlyVersions(right.version, left.version) ||
      right.builtAt.localeCompare(left.builtAt),
  );
  const keep = recentCheckpoints(
    [
      ...packages.flatMap(({ complete, version }) => (complete ? [version] : [])),
      ...candidates.flatMap(({ version }) => (version ? [version] : [])),
    ],
    installed?.tag,
  );
  const exact = new Set(installed ? [installed.tag] : []);
  if (failedVersion) exact.add(failedVersion);
  try {
    if (protectRecoveryPackages(exact, outcomes, targetPath)) {
      const selected = desktopPackageSelections(updateDirectory);
      if (builtPath) selected.add(builtPath);
      await pruneQuarantinedPackages(updateDirectory, exact);
      await pruneCheckpointPackages(packages, new Set(keep), exact, installed?.tag, selected);
    }
  } catch (error) {
    failures.push(error);
  }
  if (current && installed) {
    // The app at the target already occupies the current checkpoint's slot.
    keep.delete(installed.nightlyTag);
    await pruneRetainedBundles(candidates, keep, failures, isInUse);
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Could not prune local LastCode artifacts.");
}

export async function pruneAfterBackendReady(outcome) {
  const updateDirectory = NodePath.dirname(NodePath.dirname(outcome.path));
  if (!parseNightlyVersion(outcome.record.version)) return;
  // Readiness can arrive while the installer is still checking that launch
  // stuck. Wait for the swap and the installer's final filesystem work to finish.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    let releaseInstall;
    let releaseBuild;
    try {
      releaseInstall = acquirePortableLock(updateDirectory, INSTALL_LOCK_NAME, "install");
      releaseBuild = acquirePortableLock(updateDirectory, BUILD_LOCK_NAME, "local build");
    } catch (error) {
      releaseInstall?.();
      if (!(error instanceof PortableLockContentionError)) throw error;
      await NodeTimersPromises.setTimeout(250);
      continue;
    }
    try {
      const current = JSON.parse(NodeFS.readFileSync(outcome.path, "utf8"));
      if (
        current.phase !== "healthy" ||
        current.id !== outcome.record.id ||
        !matchesRecordedDirectory(
          current.targetPath,
          current.replacement,
          current.replacementBirthtime,
        )
      )
        return;
      await pruneLocalArtifacts(updateDirectory, {
        targetPath: current.targetPath,
        installedVersion: current.version,
        stateDir: current.stateDir,
      });
      return;
    } finally {
      releaseBuild();
      releaseInstall();
    }
  }
}
