#!/usr/bin/env node
// LastCode managed helper: lastcode-local-update

// The desktop app runs this file with Electron's bundled Node runtime. Keep it
// dependency-free so an older LastCode build can inspect and build a newer
// checkpoint before that checkpoint's dependencies have been installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  readCheckpointPostPublishPending,
  requestCheckpointServiceRunNow,
} from "./lib/lastcode-checkpoint-service-run-now.mjs";
import { triggerIntelBuild } from "./lib/lastcode-intel-build-trigger.mjs";

import {
  BUILD_LOCK_NAME,
  compareNightlyVersions,
  INSTALL_LOCK_NAME,
  parseNightlyVersion,
  pruneLocalArtifacts,
  recordDesktopPackageSelection,
} from "./lastcode-install-outcome.mjs";
import { acquirePortableLock, PortableLockContentionError } from "./lastcode-lock.mjs";

export { compareNightlyVersions, parseNightlyVersion };

const BUILD_LOG_ROTATE_BYTES = 64 * 1024 * 1024;
const CHECKPOINT_PREFIX = "lastcode/checkpoint/";
const REVISION_PREFIX = "lastcode/revision/";
const BUILD_PREFIX = "lastcode/build/";
const RESULT_PREFIX = "LASTCODE_LOCAL_UPDATE_RESULT=";
const GROUPED_RELEASE_NOTES_FORMAT = "grouped-v1";
const MAX_RELEASE_NOTE_GROUPS = 6;
const MAX_RELEASE_NOTE_ITEMS = 8;
const BUILD_LOG_TAIL_MAX_BYTES = 64 * 1024;
const BUILD_DIAGNOSTIC_MAX_CHARACTERS = 1_200;
const desktopSelectionPid = () =>
  process.env.LASTCODE_TRACK_UPDATE_SELECTION === "1" ? process.ppid : undefined;

function readJson(path) {
  return JSON.parse(NodeFS.readFileSync(path, "utf8"));
}

function readFileTail(path, maxBytes = BUILD_LOG_TAIL_MAX_BYTES) {
  const stat = NodeFS.statSync(path);
  const length = Math.min(maxBytes, stat.size);
  const buffer = Buffer.allocUnsafe(length);
  const descriptor = NodeFS.openSync(path, "r");
  try {
    const bytesRead = NodeFS.readSync(descriptor, buffer, 0, length, stat.size - length);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

export function boundedLocalBuildDiagnostic(raw) {
  const redacted = NodeUtil.stripVTControlCharacters(raw)
    .replaceAll(/(https?:\/\/)[^/@\s]+@/giu, "$1<redacted>@")
    .replaceAll(/\b(?:github_pat_|gh[pousr]_|ctx7sk-|sk-)[A-Za-z0-9_-]{8,}\b/gu, "<redacted>")
    .replaceAll(/\b((?:api[_-]?key|password|secret|token)\s*[=:]\s*)\S+/giu, "$1<redacted>")
    .split("")
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (code < 32 && character !== "\n" && character !== "\r" && character !== "\t") ||
        code === 127
        ? "�"
        : character;
    })
    .join("")
    .trim();
  return redacted.length <= BUILD_DIAGNOSTIC_MAX_CHARACTERS
    ? redacted
    : `...${redacted.slice(-(BUILD_DIAGNOSTIC_MAX_CHARACTERS - 3))}`;
}

export function localBuildFailureFingerprint({ checkpointTag, error, diagnostic }) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ checkpointTag, error, diagnostic }))
    .digest("hex");
}

export function localBuildFailureMessage(failure, fingerprint) {
  return [
    `Automated LastCode local update build alert ${fingerprint.slice(0, 12)}.`,
    `The in-app updater failed while building ${failure.checkpointTag}.`,
    `Error: ${failure.error}`,
    `Diagnostic: ${failure.diagnostic}`,
    `Build log: ${failure.logPath}`,
    `Retained build worktree: ${failure.worktreePath}`,
    "Inspect the retained worktree and build log, address the concrete failure, and leave a working up-to-date LastCode build.",
    "Use this persistent maintenance thread for the recovery; do not create a new thread and do not only report the alert.",
    "For an authorized replacement build, follow Resumable local builds in docs/lastcode/release.md and run ./scripts/lc-run package --tag <tag> with the exact installable tag. Follow the wrapper's wait instructions.",
  ].join("\n");
}

export function deliverLocalBuildFailure(options, error, overrides = {}) {
  const updateRoot = NodePath.join(options.home, ".lastcode", "local-updates");
  const logPath = NodePath.join(updateRoot, "build.log");
  const worktreePath = NodePath.join(updateRoot, "build-worktree");
  const configPath = NodePath.join(
    options.home,
    ".lastcode",
    "automation",
    "checkpoint-supervisor.json",
  );
  const lastCodeRoot = NodePath.join(options.home, ".lastcode");
  // The thread CLI opens the live database, so it must be the installed app's own build.
  const threadCliPath = NodePath.join(lastCodeRoot, "bin", "t3");
  const config = (overrides.readConfig ?? readJson)(configPath);
  if (typeof config?.recoveryThreadId !== "string" || config.recoveryThreadId.length === 0) {
    return { status: "not-configured" };
  }
  let rawDiagnostic = "";
  try {
    rawDiagnostic = (overrides.readLogTail ?? readFileTail)(logPath);
  } catch {
    // Early build failures can happen before build.log exists. The caught build
    // error is still enough to route an actionable maintenance alert.
  }
  const diagnostic = boundedLocalBuildDiagnostic(
    rawDiagnostic || (error instanceof Error ? error.message : String(error)),
  );
  const failure = {
    checkpointTag: options.checkpointTag,
    diagnostic,
    error: boundedLocalBuildDiagnostic(error instanceof Error ? error.message : String(error)),
    logPath,
    worktreePath,
  };
  const fingerprint = localBuildFailureFingerprint(failure);
  const message = localBuildFailureMessage(failure, fingerprint);
  const sendThread =
    overrides.sendThread ??
    ((threadId, threadMessage) =>
      run(
        NodePath.dirname(threadCliPath),
        threadCliPath,
        [
          "thread",
          "send",
          "--base-dir",
          lastCodeRoot,
          "--state-dir",
          NodePath.join(lastCodeRoot, "userdata"),
          threadId,
          "--message",
          threadMessage,
          "--json",
        ],
        { env: resolveDeterministicBuildEnvironment() },
      ));
  sendThread(config.recoveryThreadId, message);
  return { status: "sent", fingerprint, threadId: config.recoveryThreadId };
}

export function resolveDeterministicBuildEnvironment(environment = process.env) {
  return { ...environment, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
}

export function resolveLocalBuildEnvironment(
  worktreePath,
  environment = process.env,
  nodeExecutable,
) {
  const resolved = resolveDeterministicBuildEnvironment(environment);
  const nodePath = nodeExecutable ? `${NodePath.dirname(nodeExecutable)}${NodePath.delimiter}` : "";
  return {
    ...resolved,
    PATH: `${NodePath.join(worktreePath, "node_modules", ".bin")}${NodePath.delimiter}${nodePath}${resolved.PATH ?? ""}`,
  };
}

export function isReusableCheckpointCiStamp(
  stamp,
  checkpointTag,
  checkpointCommit,
  upstreamCommit,
) {
  return (
    stamp?.schemaVersion === 2 &&
    stamp.commit === checkpointCommit &&
    stamp.context?.kind === "checkpoint" &&
    stamp.context.checkpointTag === checkpointTag &&
    stamp.context.upstreamCommit === upstreamCommit
  );
}

function run(cwd, command, args, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: options.env ?? process.env,
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
    stdio:
      options.logFd === undefined
        ? ["ignore", "pipe", "pipe"]
        : ["ignore", options.logFd, options.logFd],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const details = options.logFd === undefined ? result.stderr.trim() : "";
    throw new Error(
      [`${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`, details]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return options.logFd === undefined ? result.stdout.trim() : "";
}

function git(repoRoot, args) {
  return run(repoRoot, "git", args);
}

function pendingPostPublishTag(repoRoot) {
  const commonDirectory = git(repoRoot, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  return readCheckpointPostPublishPending(commonDirectory)?.tag;
}

function splitLines(value) {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseInstallableTag(tag) {
  const prefix = tag.startsWith(CHECKPOINT_PREFIX)
    ? CHECKPOINT_PREFIX
    : tag.startsWith(REVISION_PREFIX)
      ? REVISION_PREFIX
      : undefined;
  if (!prefix) return undefined;
  const version = parseNightlyVersion(tag.slice(prefix.length));
  if (!version) return undefined;
  if (prefix === CHECKPOINT_PREFIX && version.revision !== 0) return undefined;
  if (prefix === REVISION_PREFIX && version.revision < 1) return undefined;
  return { prefix, tag, version };
}

function versionFromInstallableTag(tag) {
  const installable = parseInstallableTag(tag);
  if (!installable) throw new Error(`Invalid LastCode installable tag '${tag}'.`);
  return installable.version.tag.slice(1);
}

function buildTagPrefix(installableTag) {
  return `${BUILD_PREFIX}v${versionFromInstallableTag(installableTag)}.`;
}

export function resolveLatestInstallableTag(tags) {
  return tags
    .flatMap((tag) => (parseInstallableTag(tag) ? [tag] : []))
    .toSorted((left, right) =>
      compareNightlyVersions(versionFromInstallableTag(right), versionFromInstallableTag(left)),
    )[0];
}

export function parseOptions(argv) {
  const command = argv[0];
  if (command !== "inspect" && command !== "build") {
    throw new Error("Expected 'inspect' or 'build'.");
  }
  let repoRoot;
  let currentVersion;
  let checkpointTag;
  let releaseNotesFormat;
  let requestCheckpoint = false;
  let home = NodeOS.homedir();
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--request-checkpoint") {
      requestCheckpoint = true;
      continue;
    }
    if (
      !["--repo", "--current-version", "--checkpoint", "--home", "--release-notes-format"].includes(
        arg,
      )
    ) {
      throw new Error(`Unknown argument '${arg}'.`);
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${arg}.`);
    if (arg === "--repo") repoRoot = NodePath.resolve(value);
    else if (arg === "--current-version") currentVersion = value;
    else if (arg === "--checkpoint") checkpointTag = value;
    else if (arg === "--release-notes-format") releaseNotesFormat = value;
    else home = NodePath.resolve(value);
    index += 1;
  }
  if (!repoRoot) throw new Error("Missing --repo.");
  if (command === "inspect" && !currentVersion) throw new Error("Missing --current-version.");
  if (command === "build" && !checkpointTag) throw new Error("Missing --checkpoint.");
  if (command === "build" && requestCheckpoint) {
    throw new Error("--request-checkpoint is only valid for inspect.");
  }
  if (command === "build" && releaseNotesFormat !== undefined) {
    throw new Error("--release-notes-format is only valid for inspect.");
  }
  if (releaseNotesFormat !== undefined && releaseNotesFormat !== GROUPED_RELEASE_NOTES_FORMAT) {
    throw new Error(`Unsupported release notes format '${releaseNotesFormat}'.`);
  }
  return {
    command,
    repoRoot,
    home,
    currentVersion,
    checkpointTag,
    releaseNotesFormat,
    requestCheckpoint,
  };
}

export function resolveExistingBuild({
  repoRoot,
  outputRoot,
  checkpointTag,
  checkpointCommit,
  cacheVerification = false,
}) {
  const nightlyTag = `v${versionFromInstallableTag(checkpointTag)}`;
  const shortCommit = checkpointCommit.slice(0, 10);
  const outputDir = NodePath.join(outputRoot, nightlyTag, shortCommit);
  const manifestPath = NodePath.join(outputDir, "build-manifest.json");
  if (!NodeFS.existsSync(manifestPath)) return undefined;
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
  if (
    manifest.schemaVersion !== 1 ||
    manifest.checkpointTag !== checkpointTag ||
    manifest.lastCodeCommit !== checkpointCommit ||
    typeof manifest.buildTag !== "string" ||
    !manifest.buildTag.startsWith(buildTagPrefix(checkpointTag))
  ) {
    throw new Error(`Existing build manifest does not match ${checkpointTag}: ${manifestPath}`);
  }
  const required = ["nightly-mac.yml", "SHA256SUMS", ".dmg", ".zip"];
  const artifacts = NodeFS.readdirSync(outputDir);
  for (const suffix of required) {
    if (
      !artifacts.some((name) => (suffix.startsWith(".") ? name.endsWith(suffix) : name === suffix))
    ) {
      throw new Error(`Existing build is incomplete at ${outputDir}; missing ${suffix}.`);
    }
  }
  const dmgNames = artifacts.filter((name) => name.endsWith(".dmg"));
  if (dmgNames.length !== 1) {
    throw new Error(
      `Existing build must contain exactly one DMG at ${outputDir}; found ${dmgNames.length}.`,
    );
  }
  const dmgName = dmgNames[0];
  const manifestArtifact = Array.isArray(manifest.artifacts)
    ? manifest.artifacts.find((artifact) => artifact?.path === dmgName)
    : undefined;
  if (!manifestArtifact || !/^[a-f0-9]{64}$/.test(manifestArtifact.sha256)) {
    throw new Error(`Existing build manifest is missing the DMG checksum: ${manifestPath}`);
  }
  if (
    git(repoRoot, ["cat-file", "-t", manifest.buildTag]) !== "tag" ||
    git(repoRoot, ["rev-parse", `${manifest.buildTag}^{commit}`]) !== checkpointCommit
  ) {
    throw new Error(
      `Existing build is incomplete at ${outputDir}; annotated tag ${manifest.buildTag} is missing or mismatched.`,
    );
  }
  const dmgPath = NodePath.join(outputDir, dmgName);
  const fingerprint = () => {
    const stat = NodeFS.statSync(dmgPath, { bigint: true });
    return [
      checkpointCommit,
      manifestArtifact.sha256,
      dmgName,
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeNs,
      stat.ctimeNs,
    ].join(":");
  };
  const before = fingerprint();
  const cachePath = NodePath.join(outputDir, ".dmg-verification.json");
  let cached;
  if (cacheVerification) {
    try {
      cached = readJson(cachePath);
    } catch {
      /* Verify when no usable cache exists. */
    }
  }
  let valid =
    cached?.fingerprint === before && typeof cached.valid === "boolean" ? cached.valid : undefined;
  if (valid === undefined) {
    const digest = NodeCrypto.createHash("sha256");
    const descriptor = NodeFS.openSync(dmgPath, "r");
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let bytesRead;
      while ((bytesRead = NodeFS.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
        digest.update(buffer.subarray(0, bytesRead));
      }
    } finally {
      NodeFS.closeSync(descriptor);
    }
    valid = digest.digest("hex") === manifestArtifact.sha256;
    if (fingerprint() !== before) {
      throw new Error(`Existing build DMG changed during verification: ${dmgPath}`);
    }
    if (cacheVerification) {
      try {
        NodeFS.writeFileSync(cachePath, JSON.stringify({ fingerprint: before, valid }));
      } catch {
        /* A read-only artifact can still be verified without caching. */
      }
    }
  }
  if (!valid) {
    throw new Error(`Existing build DMG checksum does not match: ${dmgPath}`);
  }
  return {
    outputDir,
    manifestPath,
    dmgPath,
    dmgSha256: manifestArtifact.sha256,
  };
}

export function quarantineIncompleteBuild(
  outputRoot,
  checkpointTag,
  checkpointCommit,
  suffix = `${new Date().toISOString().replaceAll(":", "").replaceAll(".", "")}-${process.pid}`,
) {
  const nightlyTag = `v${versionFromInstallableTag(checkpointTag)}`;
  const shortCommit = checkpointCommit.slice(0, 10);
  const outputDir = NodePath.join(outputRoot, nightlyTag, shortCommit);
  if (!NodeFS.existsSync(outputDir)) return undefined;
  const quarantinePath = `${outputDir}.incomplete-${suffix}`;
  if (NodeFS.existsSync(quarantinePath)) {
    throw new Error(`Incomplete-build quarantine already exists at ${quarantinePath}.`);
  }
  NodeFS.renameSync(outputDir, quarantinePath);
  return quarantinePath;
}

function hasCommit(repoRoot, ref) {
  const result = NodeChildProcess.spawnSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
    cwd: repoRoot,
    stdio: "ignore",
  });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1 || result.status === 128) return false;
  throw new Error(
    `git cat-file -e ${ref}^{commit} failed with exit code ${result.status ?? "unknown"}.`,
  );
}

function isAncestor(repoRoot, ancestor, descendant) {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["merge-base", "--is-ancestor", ancestor, descendant],
    { cwd: repoRoot, stdio: "ignore" },
  );
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(
    `git merge-base --is-ancestor ${ancestor} ${descendant} failed with exit code ${result.status ?? "unknown"}.`,
  );
}

function parseCommitSubjects(value) {
  return value
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf("\0");
      if (separator < 0) throw new Error("Could not parse a Git commit subject.");
      return { commit: line.slice(0, separator), subject: line.slice(separator + 1).trim() };
    })
    .filter(({ subject }) => subject.length > 0);
}

const INSTALLABLE_REF_FIELDS = 6;

/** One `for-each-ref` for every installable tag; a spawn per tag cost seconds on each poll. */
function readInstallableRefs(repoRoot) {
  const fields = run(
    repoRoot,
    "git",
    [
      "for-each-ref",
      "--format=%(refname:strip=2)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)%00%(contents)%00",
      `refs/tags/${CHECKPOINT_PREFIX}`,
      `refs/tags/${REVISION_PREFIX}`,
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  ).split("\0");
  const refs = new Map();
  for (
    let index = 0;
    index + INSTALLABLE_REF_FIELDS <= fields.length;
    index += INSTALLABLE_REF_FIELDS
  ) {
    const [name, type, object, peeledType, peeledObject, message] = fields.slice(
      index,
      index + INSTALLABLE_REF_FIELDS,
    );
    refs.set(name.replace(/^\n/, ""), { type, object, peeledType, peeledObject, message });
  }
  return refs;
}

function listInstallableRefs(repoRoot, tags) {
  const refs = readInstallableRefs(repoRoot);
  return tags
    .flatMap((tag) => {
      const installable = parseInstallableTag(tag);
      if (!installable) return [];
      const ref = refs.get(tag);
      if (!ref) throw new Error(`Could not read installable tag ${tag}.`);
      const commit =
        ref.peeledType === "commit"
          ? ref.peeledObject
          : ref.type === "commit"
            ? ref.object
            : git(repoRoot, ["rev-parse", `${tag}^{commit}`]);
      const sourceCommit = /^Source-Commit:\s*(\S+)\s*$/m.exec(ref.message.trim())?.[1];
      return [{ ...installable, commit, sourceCommit }];
    })
    .toSorted((left, right) => compareNightlyVersions(left.version.tag, right.version.tag));
}

function collectLastCodeReleaseNotes(repoRoot, installables, currentInstallable, target) {
  if (!currentInstallable) return { status: "unavailable" };
  const chain = installables.filter(
    ({ version }) =>
      compareNightlyVersions(version.tag, currentInstallable.version.tag) >= 0 &&
      compareNightlyVersions(version.tag, target.version.tag) <= 0,
  );
  if (
    chain[0]?.tag !== currentInstallable.tag ||
    chain.at(-1)?.tag !== target.tag ||
    chain.some(
      ({ sourceCommit }) => sourceCommit === undefined || !hasCommit(repoRoot, sourceCommit),
    )
  ) {
    return { status: "unavailable" };
  }

  let candidates = [];
  for (let index = 1; index < chain.length; index += 1) {
    const previous = chain[index - 1];
    const next = chain[index];
    if (!previous?.sourceCommit || !next?.sourceCommit) return { status: "unavailable" };
    if (previous.sourceCommit === next.sourceCommit) continue;

    const boundary = isAncestor(repoRoot, previous.commit, next.sourceCommit)
      ? previous.commit
      : isAncestor(repoRoot, previous.sourceCommit, next.sourceCommit)
        ? previous.sourceCommit
        : undefined;
    if (!boundary) return { status: "unavailable" };

    const downstreamCommits = new Set(
      splitLines(git(repoRoot, ["cherry", target.version.nightlyTag, next.sourceCommit, boundary]))
        .filter((line) => line.startsWith("+ "))
        .map((line) => line.slice(2).split(/\s+/, 1)[0])
        .filter(Boolean),
    );
    const edgeCandidates = parseCommitSubjects(
      git(repoRoot, [
        "log",
        "--format=%H%x00%s",
        "--no-merges",
        `${boundary}..${next.sourceCommit}`,
      ]),
    ).filter(({ commit }) => downstreamCommits.has(commit));
    candidates = edgeCandidates.concat(candidates);
  }

  const items = candidates.map(({ subject }) => subject);
  return {
    status: "known",
    items: items.slice(0, MAX_RELEASE_NOTE_ITEMS),
    omittedItems: Math.max(0, items.length - MAX_RELEASE_NOTE_ITEMS),
  };
}

// Notes are context for an offer; git failures over missing tags must not hide it.
function collectLastCodeReleaseNotesOrUnavailable(...args) {
  try {
    return collectLastCodeReleaseNotes(...args);
  } catch {
    return { status: "unavailable" };
  }
}

function listUpstreamNightlyTags(repoRoot) {
  return splitLines(git(repoRoot, ["tag", "--list", "v*-nightly.*"]))
    .filter((tag) => {
      const parsed = parseNightlyVersion(tag);
      return parsed?.revision === 0 && parsed.tag === parsed.nightlyTag;
    })
    .toSorted(compareNightlyVersions);
}

function collectUpstreamReleaseNotes(repoRoot, current, target) {
  if (current.nightlyTag === target.version.nightlyTag) {
    return { groups: [], omittedGroups: 0 };
  }
  const nightlyTags = listUpstreamNightlyTags(repoRoot);
  const currentIndex = nightlyTags.indexOf(current.nightlyTag);
  const targetIndex = nightlyTags.indexOf(target.version.nightlyTag);
  // Missing or pruned upstream tags lose only these notes, never the update itself.
  if (currentIndex < 0 || targetIndex <= currentIndex) return { groups: [], omittedGroups: 0 };

  const nonEmptyGroups = nightlyTags
    .slice(currentIndex + 1, targetIndex + 1)
    .toReversed()
    .flatMap((tag) => {
      const index = nightlyTags.indexOf(tag);
      const previous = nightlyTags[index - 1];
      if (!previous) return [];
      const subjects = splitLines(
        git(repoRoot, ["log", "--format=%s", "--no-merges", `${previous}..${tag}`]),
      );
      if (subjects.length === 0) return [];
      return [
        {
          version: tag.slice(1),
          isTarget: tag === target.version.nightlyTag,
          items: subjects.slice(0, MAX_RELEASE_NOTE_ITEMS),
          omittedItems: Math.max(0, subjects.length - MAX_RELEASE_NOTE_ITEMS),
        },
      ];
    });
  return {
    groups: nonEmptyGroups.slice(0, MAX_RELEASE_NOTE_GROUPS),
    omittedGroups: Math.max(0, nonEmptyGroups.length - MAX_RELEASE_NOTE_GROUPS),
  };
}

function inspectGrouped(options, installableTags, checkpointTag, availableVersion, current) {
  const installables = listInstallableRefs(options.repoRoot, installableTags);
  const target = installables.find(({ tag }) => tag === checkpointTag);
  if (!target) throw new Error(`Could not resolve target installable ${checkpointTag}.`);
  const currentTag =
    current.revision === 0
      ? `${CHECKPOINT_PREFIX}${current.tag}`
      : `${REVISION_PREFIX}${current.tag}`;
  const currentInstallable = installables.find(({ tag }) => tag === currentTag);
  let build;
  try {
    const existing = resolveExistingBuild({
      repoRoot: options.repoRoot,
      outputRoot: NodePath.join(options.home, ".lastcode", "local-updates", "artifacts"),
      checkpointTag,
      checkpointCommit: git(options.repoRoot, ["rev-parse", `${checkpointTag}^{commit}`]),
      // Rehash only when file identity, timestamps, or the expected digest change.
      cacheVerification: true,
    });
    if (existing) build = { schemaVersion: 1, status: "built", checkpointTag, ...existing };
  } catch {
    // Incomplete or stale local packages must not hide an available update.
  }
  return {
    schemaVersion: 2,
    status: "available",
    checkpointTag,
    availableVersion,
    ...(build ? { build } : {}),
    releaseNotes: {
      lastCode: collectLastCodeReleaseNotesOrUnavailable(
        options.repoRoot,
        installables,
        currentInstallable,
        target,
      ),
      upstream: collectUpstreamReleaseNotes(options.repoRoot, current, target),
    },
  };
}

// Each build appends; past the limit the log moves to build.log.1 so the previous
// build stays readable while the file stops growing without bound.
export function rotateBuildLog(logPath, maxBytes = BUILD_LOG_ROTATE_BYTES) {
  const size = NodeFS.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
  if (size > maxBytes) NodeFS.renameSync(logPath, `${logPath}.1`);
}

export function inspect(options, overrides = {}) {
  if (!parseNightlyVersion(options.currentVersion)) {
    throw new Error(`Installed version '${options.currentVersion}' is not a LastCode nightly.`);
  }
  let checkpointRequested = false;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This dependency-free helper runs in Electron bundled Node and cannot import workspace services.
  if (options.requestCheckpoint && (overrides.platform ?? process.platform) === "darwin") {
    const request = requestCheckpointServiceRunNow(
      { homeDirectory: options.home, uid: overrides.uid ?? process.getuid() },
      overrides.runLaunchctl ? { runLaunchctl: overrides.runLaunchctl } : {},
    );
    checkpointRequested = request.status === "requested";
  }
  const localTags = splitLines(
    git(options.repoRoot, [
      "tag",
      "--list",
      `${CHECKPOINT_PREFIX}v*-nightly.*`,
      `${REVISION_PREFIX}v*-nightly.*`,
    ]),
  );
  const pending = pendingPostPublishTag(options.repoRoot);
  const installableTags = localTags.filter((tag) => tag !== pending);
  const checkpointTag = resolveLatestInstallableTag(installableTags);
  if (!checkpointTag) {
    if (checkpointRequested) return { schemaVersion: 2, status: "checkpoint-requested" };
    throw new Error("No local LastCode installable tags were found.");
  }
  const availableVersion = versionFromInstallableTag(checkpointTag);
  if (compareNightlyVersions(availableVersion, options.currentVersion) <= 0) {
    return {
      schemaVersion: options.releaseNotesFormat === GROUPED_RELEASE_NOTES_FORMAT ? 2 : 1,
      status: "up-to-date",
      checkpointRequested,
      checkpointTag,
      availableVersion,
    };
  }

  const current = parseNightlyVersion(options.currentVersion);
  if (!current) throw new Error(`Installed version '${options.currentVersion}' is invalid.`);
  if (options.releaseNotesFormat === GROUPED_RELEASE_NOTES_FORMAT) {
    return {
      ...inspectGrouped(options, installableTags, checkpointTag, availableVersion, current),
      checkpointRequested,
    };
  }
  const currentInstallable =
    current.revision === 0
      ? `${CHECKPOINT_PREFIX}${current.tag}`
      : `${REVISION_PREFIX}${current.tag}`;
  const hasCurrentInstallable =
    git(options.repoRoot, ["tag", "--list", currentInstallable]) === currentInstallable;
  const base = hasCurrentInstallable ? currentInstallable : current.nightlyTag;
  const releaseNotes = splitLines(
    git(options.repoRoot, ["log", "--format=%s", "--no-merges", `${base}..${checkpointTag}`]),
  ).slice(0, 40);
  return {
    schemaVersion: 1,
    status: "available",
    checkpointRequested,
    checkpointTag,
    availableVersion,
    releaseNotes,
  };
}

function resolveMise(home) {
  const candidates = [
    process.env.MISE_BIN,
    "/opt/homebrew/bin/mise",
    "/usr/local/bin/mise",
    NodePath.join(home, ".local", "bin", "mise"),
  ].filter(Boolean);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (!found) throw new Error("mise was not found. Install mise or set MISE_BIN.");
  return found;
}

export function resolveMiseNodeExecutable(cwd, mise, runCommand = run) {
  // Older installable tags can require a different tooling runtime than engines.node.
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(cwd, "package.json"), "utf8"));
  const nodeTool = manifest.scripts["lastcode:ci"].match(/\bnode@\d+\.\d+\.\d+\b/u)?.[0];
  if (!nodeTool) throw new Error("The target tag's lastcode:ci command must pin a Node runtime.");
  const installRoot = runCommand(cwd, mise, ["where", nodeTool]);
  const executable = NodePath.join(installRoot, "bin", "node");
  if (!NodeFS.existsSync(executable)) {
    throw new Error(`mise did not provide the expected ${nodeTool} executable at ${executable}.`);
  }
  return executable;
}

export function prepareBuildWorktree(repoRoot, worktreePath, checkpointTag, logFd) {
  const sourceCommonDir = NodePath.resolve(
    repoRoot,
    git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  if (NodeFS.existsSync(worktreePath)) {
    const status = git(worktreePath, ["status", "--porcelain", "--untracked-files=all"]);
    if (status) throw new Error(`Dedicated local-update worktree is not clean:\n${status}`);
    const targetCommonDir = git(worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (NodePath.resolve(targetCommonDir) !== sourceCommonDir) {
      throw new Error(`Refusing to reuse unrelated directory ${worktreePath}.`);
    }
    run(worktreePath, "git", ["checkout", "--detach", "--force", checkpointTag], { logFd });
  } else {
    NodeFS.mkdirSync(NodePath.dirname(worktreePath), { recursive: true });
    run(repoRoot, "git", ["worktree", "add", "--detach", worktreePath, checkpointTag], { logFd });
  }
  const status = git(worktreePath, ["status", "--porcelain", "--untracked-files=all"]);
  if (status) throw new Error(`Dedicated local-update worktree is not clean:\n${status}`);
}

export function acquireBuildLock(updateRoot) {
  return acquirePortableLock(updateRoot, BUILD_LOCK_NAME, "local build");
}

function buildUnlocked(options, updateRoot) {
  const checkpointCommit = git(options.repoRoot, [
    "rev-parse",
    `${options.checkpointTag}^{commit}`,
  ]);
  if (options.checkpointTag === pendingPostPublishTag(options.repoRoot)) {
    throw new Error(`Checkpoint ${options.checkpointTag} is waiting for its post-publish command.`);
  }
  const outputRoot = NodePath.join(updateRoot, "artifacts");
  let existing;
  let incompleteBuildError;
  try {
    existing = resolveExistingBuild({
      repoRoot: options.repoRoot,
      outputRoot,
      checkpointTag: options.checkpointTag,
      checkpointCommit,
    });
  } catch (error) {
    incompleteBuildError = error;
  }
  if (existing) {
    return completeLocalBuild(options, checkpointCommit, existing);
  }

  NodeFS.mkdirSync(updateRoot, { recursive: true });
  const logPath = NodePath.join(updateRoot, "build.log");
  rotateBuildLog(logPath);
  const logFd = NodeFS.openSync(logPath, "a", 0o600);
  try {
    NodeFS.writeSync(logFd, `\n[${new Date().toISOString()}] Building ${options.checkpointTag}\n`);
    const quarantinePath = quarantineIncompleteBuild(
      outputRoot,
      options.checkpointTag,
      checkpointCommit,
    );
    if (quarantinePath) {
      NodeFS.writeSync(
        logFd,
        `Quarantined incomplete output at ${quarantinePath}.${
          incompleteBuildError instanceof Error ? ` ${incompleteBuildError.message}` : ""
        }\n`,
      );
    }
    const worktreePath = NodePath.join(updateRoot, "build-worktree");
    prepareBuildWorktree(options.repoRoot, worktreePath, options.checkpointTag, logFd);
    const mise = resolveMise(options.home);
    const nodeExecutable = resolveMiseNodeExecutable(worktreePath, mise);
    const buildEnvironment = resolveLocalBuildEnvironment(
      worktreePath,
      process.env,
      nodeExecutable,
    );
    const installer = NodePath.join(options.repoRoot, "node_modules", ".bin", "vp");
    if (!NodeFS.existsSync(installer)) {
      throw new Error(`Checkpoint automation dependencies are missing at ${installer}.`);
    }
    // The retained build worktree can otherwise keep stale snapshots of local
    // file dependencies when their source changes without a lockfile change.
    run(worktreePath, installer, ["install", "--frozen-lockfile", "--force"], {
      logFd,
      env: buildEnvironment,
    });
    const installable = parseInstallableTag(options.checkpointTag);
    if (!installable) throw new Error(`Invalid installable tag '${options.checkpointTag}'.`);
    const upstreamCommit = git(options.repoRoot, [
      "rev-parse",
      `${installable.version.nightlyTag}^{commit}`,
    ]);
    const commonGitDirectory = NodePath.resolve(
      options.repoRoot,
      git(options.repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    );
    const stampPath = NodePath.join(commonGitDirectory, "lastcode-ci", `${checkpointCommit}.json`);
    let reusableCiStamp = false;
    if (NodeFS.existsSync(stampPath)) {
      try {
        reusableCiStamp = isReusableCheckpointCiStamp(
          JSON.parse(NodeFS.readFileSync(stampPath, "utf8")),
          options.checkpointTag,
          checkpointCommit,
          upstreamCommit,
        );
      } catch {
        reusableCiStamp = false;
      }
    }
    if (reusableCiStamp) {
      NodeFS.writeSync(logFd, `Reusing full local CI stamp: ${stampPath}\n`);
    } else {
      run(
        worktreePath,
        nodeExecutable,
        ["scripts/lastcode-local-ci.ts", "--full", "--checkpoint", options.checkpointTag],
        { logFd, env: buildEnvironment },
      );
    }
    run(
      worktreePath,
      nodeExecutable,
      [
        "scripts/lastcode-build-mac.ts",
        "--arch",
        "arm64",
        "--checkpoint",
        options.checkpointTag,
        "--output-root",
        outputRoot,
      ],
      { logFd, env: buildEnvironment },
    );
  } catch (error) {
    throw new Error(
      `Local LastCode build failed. See ${logPath}. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    NodeFS.closeSync(logFd);
  }

  const built = resolveExistingBuild({
    repoRoot: options.repoRoot,
    outputRoot,
    checkpointTag: options.checkpointTag,
    checkpointCommit,
  });
  if (!built)
    throw new Error(`Build completed without a usable artifact for ${options.checkpointTag}.`);
  return completeLocalBuild(options, checkpointCommit, built);
}

export function completeLocalBuild(options, checkpointCommit, artifact, overrides = {}) {
  const intelTrigger = triggerIntelBuild(
    {
      home: options.home,
      repoRoot: options.repoRoot,
      tag: options.checkpointTag,
      commit: checkpointCommit,
    },
    overrides,
  );
  if (intelTrigger.status === "failed") {
    process.stderr.write(
      `[lastcode:local-update] Local package is ready; Intel dispatch failed: ${intelTrigger.error}\n`,
    );
  }
  return {
    schemaVersion: 1,
    status: "built",
    checkpointTag: options.checkpointTag,
    ...artifact,
    intelTrigger,
  };
}

async function build(options) {
  if (!parseInstallableTag(options.checkpointTag)) {
    throw new Error(`Invalid installable tag '${options.checkpointTag}'.`);
  }
  const updateRoot = NodePath.join(options.home, ".lastcode", "local-updates");
  let releaseLock;
  try {
    releaseLock = acquireBuildLock(updateRoot);
  } catch (error) {
    if (!(error instanceof PortableLockContentionError)) {
      reportLocalBuildFailure(options, error);
    }
    throw error;
  }
  let result;
  let buildError;
  try {
    result = buildUnlocked(options, updateRoot);
    const selectionPid = desktopSelectionPid();
    if (selectionPid) recordDesktopPackageSelection(updateRoot, selectionPid, result.outputDir);
    try {
      const releaseInstall = acquirePortableLock(updateRoot, INSTALL_LOCK_NAME, "install");
      try {
        await pruneLocalArtifacts(updateRoot, {
          builtPath: result.outputDir,
        });
      } finally {
        releaseInstall();
      }
    } catch (error) {
      if (!(error instanceof PortableLockContentionError)) {
        process.stderr.write(
          `[lastcode:local-update] Could not prune local artifacts: ${error.message}\n`,
        );
      }
    }
  } catch (error) {
    buildError = error;
  } finally {
    releaseLock();
  }
  if (buildError !== undefined) {
    reportLocalBuildFailure(options, buildError);
    throw buildError;
  }
  return result;
}

function reportLocalBuildFailure(options, buildError) {
  try {
    const delivery = deliverLocalBuildFailure(options, buildError);
    if (delivery.status === "not-configured") {
      process.stderr.write(
        "[lastcode:local-update] The maintenance thread is not configured; the build failure was not posted.\n",
      );
    }
  } catch (deliveryError) {
    process.stderr.write(
      `[lastcode:local-update] Could not post the build failure to the maintenance thread: ${deliveryError instanceof Error ? deliveryError.message : String(deliveryError)}\n`,
    );
  }
}

function inspectForDesktopSelection(options) {
  const result = inspect(options);
  const selectionPid = desktopSelectionPid();
  if (!selectionPid || (!result.build && result.status !== "up-to-date")) return result;
  const updateRoot = NodePath.join(options.home, ".lastcode", "local-updates");
  const { build, ...available } = result;
  // The collector needs both locks; selection can use either. An installer
  // finishing launch or a builder publishing alone needn't block inspection.
  for (const [lockName, activity] of [
    [INSTALL_LOCK_NAME, "install"],
    [BUILD_LOCK_NAME, "local build"],
  ]) {
    let release;
    try {
      release = acquirePortableLock(updateRoot, lockName, activity);
    } catch (error) {
      if (!(error instanceof PortableLockContentionError)) throw error;
      continue;
    }
    try {
      if (build && !NodeFS.existsSync(build.dmgPath)) return available;
      recordDesktopPackageSelection(updateRoot, selectionPid, build?.outputDir);
      return result;
    } finally {
      release();
    }
  }
  // Report availability without claiming a cached download we couldn't pin.
  return available;
}

async function main(argv) {
  const options = parseOptions(argv);
  const result =
    options.command === "inspect" ? inspectForDesktopSelection(options) : await build(options);
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `[lastcode:local-update] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

export { RESULT_PREFIX };
