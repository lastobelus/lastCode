// oxlint-disable effecttsgo/node-builtin-import -- Owns the Vitest host's exit status and attempt receipt.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Reporter } from "vite-plus/test/node";

interface TestFile {
  readonly path: string;
  readonly project: string;
}

const FILE_FAILURE_EXIT_CODE = 79;

function isTestFile(value: unknown): value is TestFile {
  return (
    typeof value === "object" &&
    value !== null &&
    "path" in value &&
    typeof value.path === "string" &&
    NodePath.isAbsolute(value.path) &&
    "project" in value &&
    typeof value.project === "string"
  );
}

export function readCheckpointTestFiles(path: string, status: "failed" | "passed"): TestFile[] {
  try {
    const report: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (
      typeof report === "object" &&
      report !== null &&
      "status" in report &&
      report.status === status &&
      "files" in report &&
      Array.isArray(report.files) &&
      report.files.every(isTestFile)
    ) {
      return report.files;
    }
  } catch {
    // An absent or unreadable receipt cannot justify a retry or prove recovery.
  }
  return [];
}

export function coversCheckpointTestFiles(
  actual: readonly TestFile[],
  expected: readonly TestFile[],
) {
  const identities = new Set(actual.map(({ path, project }) => JSON.stringify([path, project])));
  return expected.every(({ path, project }) => identities.has(JSON.stringify([path, project])));
}

export default class CheckpointTestReporter implements Reporter {
  #expectedCount = 0;
  #closed = false;
  #shutdownTimedOut = false;

  onInit: NonNullable<Reporter["onInit"]> = (context) => {
    const close = context.close.bind(context);
    context.close = async () => {
      await close();
      this.#closed = true;
    };
  };

  onTestRunStart: NonNullable<Reporter["onTestRunStart"]> = (specs) => {
    this.#expectedCount = specs.length;
    const firstReport = process.env.LASTCODE_CHECKPOINT_FAILED_TEST_REPORT;
    if (!firstReport) return;
    const failed = readCheckpointTestFiles(firstReport, "failed");
    const expectedPaths = new Set(failed.map((file) => file.path));
    const actual = specs.map((spec) => ({ path: spec.moduleId, project: spec.project.name }));
    // Vitest's positional path filters can match additional files by substring.
    if (
      failed.length === 0 ||
      actual.some((file) => !expectedPaths.has(file.path)) ||
      !coversCheckpointTestFiles(actual, failed)
    ) {
      throw new Error("The checkpoint retry selected a different set of test files or projects.");
    }
  };

  onProcessTimeout() {
    this.#shutdownTimedOut = true;
  }

  onTestRunEnd: NonNullable<Reporter["onTestRunEnd"]> = (modules, unhandledErrors, status) => {
    const path = process.env.LASTCODE_CHECKPOINT_TEST_REPORT;
    const isRetry = Boolean(process.env.LASTCODE_CHECKPOINT_FAILED_TEST_REPORT);
    if (
      !path ||
      status === "interrupted" ||
      unhandledErrors.length > 0 ||
      modules.length !== this.#expectedCount ||
      modules.some((module) => module.state() === "pending" || module.state() === "queued") ||
      (status === "passed" && !isRetry)
    )
      return;

    const files = modules
      .filter(
        (module) =>
          module.state() === status &&
          (status === "failed" || module.children.allTests("passed").next().done === false),
      )
      .map((module) => ({ path: module.moduleId, project: module.project.name }));
    if (files.length === 0) return;

    // Vitest reports modules before teardown. A later runner error sets the exit code back to 1.
    // Publish the file receipt only if the classified outcome survives shutdown.
    if (status === "failed") {
      if (process.exitCode !== 1) return;
      process.exitCode = FILE_FAILURE_EXIT_CODE;
    }
    process.once("exit", (code) => {
      if (code === FILE_FAILURE_EXIT_CODE) process.exitCode = 1;
      if (
        this.#closed &&
        !this.#shutdownTimedOut &&
        code === (status === "failed" ? FILE_FAILURE_EXIT_CODE : 0)
      ) {
        NodeFS.writeFileSync(path, JSON.stringify({ status, files }));
      }
    });
  };
}
