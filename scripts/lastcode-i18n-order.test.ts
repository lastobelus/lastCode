// oxlint-disable effecttsgo/node-builtin-import -- A disposable Git repository exercises the CLI against real commits.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

it("checks shared keys against the merge base or the pinned checkpoint commit", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "catalog-order-"));
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const catalog = "apps/mobile/src/i18n/translations/es.json";
  const write = (file: string, source: string) => {
    const target = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, source);
  };
  const commit = (message: string) => {
    git("add", ".");
    git("-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const check = (...args: string[]) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "lastcode-i18n-order.ts"), ...args],
      { cwd: root, encoding: "utf8" },
    );

  try {
    git("init", "-q");
    git("config", "user.name", "Catalog test");
    git("config", "user.email", "catalog-test@example.invalid");
    write(catalog, '{"first": "", "upstream-only": "", "second": ""}');
    const base = commit("upstream order");
    write(catalog.replace("es.json", "en.json"), '{"another-upstream-only-file": ""}');
    write(catalog, '{"second": "", "first": ""}');
    const checkpoint = commit("new upstream order");
    git("update-ref", "refs/remotes/origin/main", base);
    NodeFS.unlinkSync(NodePath.join(root, catalog.replace("es.json", "en.json")));
    write(catalog.replace("es.json", "fork.json"), '{"fork-only-file": ""}');
    write(catalog, '{"first": "", "fork-only": "", "second": ""}');

    const ordinary = check();
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(ordinary.stdout).toContain("catalogs checked: 1");
    const rebased = check("--upstream", checkpoint);
    expect(rebased.status).toBe(1);
    expect(rebased.stderr).toContain(
      `${catalog}: keep upstream's key order. "second" must come before "first".`,
    );

    write(catalog, '{"second": "", "fork-only": "", "first": ""}');
    const fixed = check("--upstream", checkpoint);
    expect(fixed.status, fixed.stderr).toBe(0);
    const reordered = check();
    expect(reordered.status).toBe(1);
    expect(reordered.stderr).toContain(
      `${catalog}: keep upstream's key order. "first" must come before "second".`,
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
