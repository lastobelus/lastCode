// oxlint-disable effecttsgo/node-builtin-import -- This test exercises the host runtime using real Node fixture APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

const workflow = NodeFS.readFileSync(
  NodePath.resolve(import.meta.dirname, "../.github/workflows/ci.yml"),
  "utf8",
);

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

const standardHostedRunners = new Set(["ubuntu-24.04", "macos-26"]);

const hasNonstandardRunnerConfiguration = (source: string): boolean => {
  const document: unknown = parse(source);
  const jobs = asRecord(asRecord(document)?.jobs);
  if (jobs === undefined) return true;

  for (const value of Object.values(jobs)) {
    const job = asRecord(value);
    if (job === undefined) return true;
    const runsOn = job["runs-on"];
    const runners = typeof runsOn === "string" ? [runsOn] : Array.isArray(runsOn) ? runsOn : [];
    if (runners.length === 0 || runners.some((runner) => !standardHostedRunners.has(runner)))
      return true;
  }
  return false;
};

const gateBlock = /^  ci_gate:\n(?<body>[\s\S]*)$/mu.exec(workflow)?.groups?.body;
if (!gateBlock) throw new Error("CI workflow is missing the ci_gate job.");

const checkBlock = /^  lint:\n(?<body>[\s\S]*?)(?=^  \S)/mu.exec(workflow)?.groups?.body;
if (!checkBlock) throw new Error("CI workflow is missing the lint job.");

const gateScriptBody = /        run: \|\n(?<body>(?:          .*\n?)*)$/u.exec(gateBlock)?.groups
  ?.body;
if (!gateScriptBody) throw new Error("CI workflow is missing the CI Gate decision script.");

const gateScript = gateScriptBody
  .split("\n")
  .map((line) => line.replace(/^ {10}/u, ""))
  .join("\n");

const successfulGateEnvironment = { CHECK_RESULT: "success" };

const runGate = (overrides: Readonly<Record<string, string>> = {}): number | null =>
  NodeChildProcess.spawnSync("bash", ["-c", gateScript], {
    env: { ...process.env, ...successfulGateEnvironment, ...overrides },
    stdio: "ignore",
  }).status;

describe("LastCode GitHub CI workflow", () => {
  it("targets the downstream branch on standard GitHub runners", () => {
    expect(workflow).toContain(
      "run-name: \"${{ github.event.action == 'edited' && !github.event.changes.base && 'Metadata only: ' || '' }}CI ${{ github.event_name }} PR #${{ github.event.pull_request.number }} head ${{ github.event.pull_request.head.sha }} base ${{ github.event.pull_request.base.sha }} merge ${{ github.sha }}\"",
    );
    expect(workflow).toContain("push:\n    branches:\n      - lastcode/main");
    expect(workflow).toContain("permissions:\n  contents: read");
    expect(checkBlock).toContain(
      "# Carry compilation needs historical blobs, including files excluded by sparse checkouts.\n          fetch-depth: 0",
    );
    expect(checkBlock).toContain(
      "- name: Validate carry group assignments and same-base compilation",
    );
    expect(checkBlock).toContain("BASE_SHA: ${{ github.event.pull_request.base.sha }}");
    expect(checkBlock).toContain("HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
    expect(checkBlock).toContain("PR_NUMBER: ${{ github.event.pull_request.number }}");
    expect(checkBlock).toContain(
      "git fetch --no-tags origin 'refs/lastcode/carry-sources/*:refs/lastcode/carry-sources/*'",
    );
    expect(checkBlock).toContain("node scripts/lastcode-carry-ci.ts");
    expect(hasNonstandardRunnerConfiguration(workflow)).toBe(false);
    expect(workflow).toContain("runs-on: ubuntu-24.04");
    expect(workflow).toContain("runs-on: macos-26");
  });

  it("rejects tracked PR evidence but permits removing it", () => {
    const steps = asRecord(asRecord(asRecord(parse(workflow))?.jobs)?.lint)?.steps;
    if (!Array.isArray(steps)) throw new Error("CI lint job is missing its steps.");
    const assetChecks = steps
      .map(asRecord)
      .filter((step) => step?.name === "Reject repository-owned PR assets");
    expect(assetChecks).toHaveLength(1);
    const assetCheck = assetChecks[0];
    expect(assetCheck?.if).toBeUndefined();
    const script = assetCheck?.run;
    if (typeof script !== "string") throw new Error("PR asset check is missing its script.");

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pr-assets-"));
    const git = (args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: directory, stdio: "ignore" });
    const runCheck = () =>
      NodeChildProcess.spawnSync("bash", ["-e", "-c", script], {
        cwd: directory,
        encoding: "utf8",
      });
    try {
      git(["init", "--quiet"]);
      NodeFS.mkdirSync(NodePath.join(directory, ".github/pr-assets"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(directory, ".github/pr-assets/evidence.txt"), "evidence");
      git(["add", ".github/pr-assets/evidence.txt"]);
      const rejected = runCheck();
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain(".github/pr-assets/evidence.txt");

      git(["rm", "--force", ".github/pr-assets/evidence.txt"]);
      expect(runCheck().status).toBe(0);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("validates topic bases and retargeted PRs without enabling upstream mirror pushes", () => {
    const triggers = asRecord(asRecord(parse(workflow))?.on);
    const pullRequest = asRecord(triggers?.pull_request);
    expect(pullRequest?.branches).toBeUndefined();
    expect(pullRequest?.["branches-ignore"]).toEqual(["main"]);
    expect(pullRequest?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
      "edited",
    ]);
    expect(asRecord(triggers?.push)?.branches).toEqual(["lastcode/main"]);
  });

  it("isolates metadata checks and skips metadata work and report publication", () => {
    for (const filename of ["ci.yml", "mobile-fingerprint-check.yml"]) {
      const source = NodeFS.readFileSync(
        NodePath.resolve(import.meta.dirname, "../.github/workflows", filename),
        "utf8",
      );
      const doc = asRecord(parse(source));
      const metadataRunPrefix = filename === "mobile-fingerprint-check.yml" ? "edit" : "metadata";
      expect(asRecord(doc?.concurrency)?.group).toContain(
        `format('${metadataRunPrefix}-{0}', github.run_id)`,
      );
      for (const [id, value] of Object.entries(asRecord(doc?.jobs) ?? {})) {
        if (filename === "ci.yml" && id === "ci_gate") continue;
        const job = asRecord(value);
        if (filename === "mobile-fingerprint-check.yml" && id === "fingerprint") {
          expect(job?.needs).toBe("detect");
          expect(job?.if).toBe("needs.detect.outputs.relevant == 'true'");
          continue;
        }
        expect(job?.if).toContain("github.event.action != 'edited' || github.event.changes.base");
      }
    }
    const jobs = asRecord(asRecord(parse(workflow))?.jobs);
    expect(asRecord(jobs?.check)?.name).toBe(
      "${{ github.event.action == 'edited' && !github.event.changes.base && 'Check (metadata edit)' || 'Check' }}",
    );
    const report = parse(
      NodeFS.readFileSync(
        NodePath.resolve(import.meta.dirname, "../.github/workflows/thread-transfer-report.yml"),
        "utf8",
      ),
    );
    expect(asRecord(asRecord(asRecord(report)?.jobs)?.publish)?.if).toContain(
      "!startsWith(github.event.workflow_run.display_title, 'Metadata only: ')",
    );
  });

  it("rejects nonstandard and dynamic runners without matching comments or mirror files", () => {
    expect(
      hasNonstandardRunnerConfiguration(
        'jobs:\n  test:\n    runs-on: "blacksmith-8vcpu-ubuntu-2404"',
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ${{ matrix.runner }}\n    strategy:\n      matrix:\n        runner: [blacksmith-8vcpu-ubuntu-2404]",
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ${{ matrix.runner || 'ubuntu-24.04' }}\n    strategy:\n      matrix:\n        runner: [blacksmith-8vcpu-ubuntu-2404]",
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ${{ matrix['runner'] }}\n    strategy:\n      matrix:\n        runner: [blacksmith-8vcpu-ubuntu-2404]",
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: { group: hosted-runners, labels: blacksmith-8vcpu-ubuntu-2404 }",
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: { group: hosted-runners, labels: '${{ matrix.runner }}' }\n    strategy:\n      matrix:\n        runner: [blacksmith-8vcpu-ubuntu-2404]",
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ${{ matrix.target.runner }}\n    strategy:\n      matrix:\n        target: [{ runner: blacksmith-8vcpu-ubuntu-2404 }]",
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ubuntu-24.04 # blacksmith-8vcpu-ubuntu-2404",
      ),
    ).toBe(false);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    name: don't migrate runners # blacksmith-8vcpu-ubuntu-2404\n    runs-on: ubuntu-24.04",
      ),
    ).toBe(false);
    expect(
      hasNonstandardRunnerConfiguration(
        'jobs:\n  test:\n    runs-on: ${{ matrix.runner }}\n    strategy:\n      matrix:\n        include: [{ note: "keep\n          # temporarily", runner: blacksmith-8vcpu-ubuntu-2404 }]',
      ),
    ).toBe(true);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: cat /etc/apt/blacksmith-cache.txt",
      ),
    ).toBe(false);
    expect(
      hasNonstandardRunnerConfiguration(
        "jobs:\n  test:\n    runs-on: ${{ matrix.runner }}\n    strategy:\n      matrix: ${{ fromJSON(needs.prepare.outputs.matrix) }}",
      ),
    ).toBe(true);
  });

  it("keeps the stable gate behind the complete upstream validation gate", () => {
    const jobs = asRecord(asRecord(parse(workflow))?.jobs);
    const check = asRecord(jobs?.check);
    const gate = asRecord(jobs?.ci_gate);
    expect(check?.needs).toEqual([
      "changes",
      "lint",
      "build",
      "test",
      "test_web",
      "test_server",
      "rust",
      "mobile_native_static_analysis",
      "release_smoke",
    ]);
    expect(gate?.needs).toEqual(["check"]);
    expect(gate?.name).toBe("CI Gate");
    expect(gate?.permissions).toEqual({ actions: "read" });
    expect(gateBlock).toContain("Verify source CI for metadata edit");
    expect(gateBlock).toContain("await verifyMetadataCi({github, context, core});");
    expect(gateBlock).not.toContain("actions/checkout");
    expect(gateBlock).toContain("if: ${{ always() }}");

    const steps = asRecord(jobs?.test)?.steps;
    if (!Array.isArray(steps)) throw new Error("CI test job is missing its steps.");
    const script = steps.map(asRecord).find((step) => step?.name === "Test release checks")?.run;
    if (typeof script !== "string") throw new Error("CI test job is missing its release checks.");
    const result = NodeChildProcess.spawnSync(
      "bash",
      ["-e", "-c", `node() { printf '%s\\n' "$@"; }\n${script}`],
      { cwd: NodePath.resolve(import.meta.dirname, ".."), encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    const [flag, ...files] = result.stdout.trim().split("\n");
    expect(flag).toBe("--test");
    expect(files).toContain(".github/scripts/lastcode-metadata-ci-gate.test.cjs");
  });

  it.each([
    {
      filters: [
        "!t3",
        "!@t3tools/monorepo",
        "!@t3tools/web",
        "!@t3tools/mobile",
        "!@t3tools/scripts",
        "!@t3tools/shared",
      ],
    },
    { filters: ["@t3tools/scripts"] },
    { filters: ["@t3tools/desktop", "@t3tools/ssh"] },
  ])("forwards package filters $filters on the project Node", ({ filters }) => {
    const steps = asRecord(asRecord(asRecord(parse(workflow))?.jobs)?.test)?.steps;
    if (!Array.isArray(steps)) throw new Error("CI test job is missing its steps.");
    const script = steps.map(asRecord).find((step) => step?.name === "Test")?.run;
    if (typeof script !== "string") throw new Error("CI test job is missing its test script.");

    const result = NodeChildProcess.spawnSync(
      "bash",
      ["-e", "-c", `vp() { printf '%s\\n' "$*"; }\n${script}`],
      { env: { ...process.env, TEST_FILTERS: filters.join(" ") }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      `run --parallel --concurrency-limit 4 ${filters.map((filter) => `--filter ${filter}`).join(" ")} test`,
    ]);
  });

  it("passes only after complete validation succeeds", () => {
    expect(runGate()).toBe(0);
    for (const result of ["failure", "cancelled", "skipped", "", "pending"]) {
      expect(runGate({ CHECK_RESULT: result })).not.toBe(0);
    }
  });
});
