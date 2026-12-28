// oxlint-disable effecttsgo/node-builtin-import -- Tests reconstruct disposable Git histories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import { assertMigrationHistory, readMigrationIdentities } from "./lastcode-migration-history.ts";

const ROOT = "apps/server/src/persistence/";
const legacyHistories = (name = "Annotation", extra = "") =>
  `export const legacyMigrationHistories = [
    { source: "lastcode/build/released", entries: [[42, "${name}"]], },
    ${extra}
  ] as const;`;
const registry = (names: ReadonlyArray<string>, downstream = false) =>
  names.map((name, i) => `import Migration${i} from "./Migrations/${name}.ts";`).join("\n") +
  `\nexport const ${downstream ? "lastcodeMigrationEntries" : "migrationEntries"} = [\n` +
  names.map((name, i) => `  [${i + 1}, "${name}", Migration${i}],`).join("\n") +
  "\n] as const;\n";

function fixture(
  run: (
    repo: string,
    git: (...args: Array<string>) => string,
    write: (path: string, source: string) => void,
  ) => void,
) {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "migration-history-"));
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path: string, source: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, path), source);
  };
  try {
    git("init", "-q");
    git("config", "user.name", "Migration Test");
    git("config", "user.email", "migration@example.com");
    git("config", "commit.gpgsign", "false");
    run(repo, git, write);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
}

describe("checkpoint migration history", () => {
  it("accepts comments between literal entries without stripping identity text", () => {
    const source = registry(["First", "Second"]);
    const commented = source
      .replace('  [1, "First"', '  // Released in previews.\n  [1, "First"')
      .replace(
        '  [2, "Second"',
        '  /* Preserve the ledger.\n     Append future migrations. */\n  [2, "Second"',
      )
      .replace("\n] as const;", " // Trailing comment\n/* End of registry */\n] as const;");
    assert.deepStrictEqual(
      readMigrationIdentities(commented, "migrationEntries"),
      readMigrationIdentities(source, "migrationEntries"),
    );
    assert.equal(
      readMigrationIdentities(
        source.replace('"First",', '"First///*literal*/",'),
        "migrationEntries",
      )[0]?.name,
      "First///*literal*/",
    );
    assert.throws(
      () =>
        readMigrationIdentities(
          source.replace("  [2,", "  /* unfinished\n  [2,"),
          "migrationEntries",
        ),
      /Unsupported entry/,
    );
    assert.throws(
      () =>
        readMigrationIdentities(
          source.replace("  [2,", "  // comment\n  ...makeRegistry(),\n  [2,"),
          "migrationEntries",
        ),
      /Unsupported entry/,
    );
  });

  it("reads private and exported literal registries identically", () => {
    const exported = registry(["First", "Second"]);
    const privateRegistry = exported.replace(
      "export const migrationEntries",
      "const migrationEntries",
    );
    assert.deepStrictEqual(
      readMigrationIdentities(privateRegistry, "migrationEntries", true),
      readMigrationIdentities(exported, "migrationEntries"),
    );
    assert.throws(
      () => readMigrationIdentities(privateRegistry, "migrationEntries"),
      /Missing literal/,
    );
    assert.deepStrictEqual(
      readMigrationIdentities(privateRegistry + "\n" + exported, "migrationEntries"),
      readMigrationIdentities(exported, "migrationEntries"),
    );
    assert.throws(
      () =>
        readMigrationIdentities(
          privateRegistry.replace(
            "const migrationEntries = [",
            "const migrationEntries = makeRegistry([",
          ),
          "migrationEntries",
        ),
      /Missing literal/,
    );
  });

  it("reads multiline lazy tuples without evaluating their imports", () => {
    const source = `const migrationEntries = [
      [1, "First", () => import("./Migrations/First.ts")],
      [
        2,
        "Second",
        () => import("./Migrations/Second.ts"),
      ],
    ] as const;`;
    assert.deepStrictEqual(
      readMigrationIdentities(source, "migrationEntries", true),
      readMigrationIdentities(registry(["First", "Second"]), "migrationEntries"),
    );
    for (const specifier of [
      '"./Migrations/" + name',
      '"./Migrations/Second.ts?other.ts"',
      '"./Migrations/Second.ts#other.ts"',
      '"./Migrations/%53econd.ts"',
    ]) {
      assert.throws(
        () =>
          readMigrationIdentities(
            source.replace('"./Migrations/Second.ts"', specifier),
            "migrationEntries",
            true,
          ),
        /Unsupported entry/,
      );
    }
  });

  it("rejects duplicate slots, duplicate names, and computed registries", () => {
    const source = registry(["First", "Second"], true);
    assert.throws(
      () =>
        readMigrationIdentities(
          source.replace('[2, "Second"', '[1, "Second"'),
          "lastcodeMigrationEntries",
        ),
      /Duplicate or unordered/,
    );
    assert.throws(
      () =>
        readMigrationIdentities(
          source.replace('[2, "Second"', '[2, "First"'),
          "lastcodeMigrationEntries",
        ),
      /Duplicate or unordered/,
    );
    assert.throws(
      () =>
        readMigrationIdentities(
          source.replace('[2, "Second", Migration1]', "...otherMigrations"),
          "lastcodeMigrationEntries",
        ),
      /Unsupported entry/,
    );
  });

  it("checks feature-owned migrations and rejects imports outside server source", () =>
    fixture((repo, git, write) => {
      const commit = () => {
        git("add", ".");
        git("commit", "-qm", "Fixture migration history");
        return git("rev-parse", "HEAD");
      };
      write(
        `${ROOT}Migrations.ts`,
        `const migrationEntries = [
          [1, "Initial", () => import("./Migrations/Initial.ts")],
        ] as const;`,
      );
      write(`${ROOT}Migrations/Initial.ts`, 'export default "initial";\n');
      const upstream = commit();
      const featureRegistry = registry(["ActionResumeRuns"], true).replace(
        "./Migrations/ActionResumeRuns.ts",
        "../actionResume/ActionRunMigration.ts",
      );
      write(`${ROOT}LastCodeMigrations.ts`, featureRegistry);
      write("apps/server/src/actionResume/ActionRunMigration.ts", 'export default "runs";\n');
      write(`${ROOT}LegacyMigrationHistories.ts`, legacyHistories());
      write(`${ROOT}DatabaseMigrations.ts`, "// conversion\n");
      write(`${ROOT}DatabaseMigrations.test.ts`, "// upgrade fixtures\n");
      const previous = commit();
      const check = () =>
        assertMigrationHistory({
          repoRoot: repo,
          candidateRef: "HEAD",
          upstreamRef: upstream,
          previousRef: previous,
        });
      assert.doesNotThrow(check);
      write(`${ROOT}Migrations/Initial.ts`, 'export default "changed";\n');
      commit();
      assert.throws(check, /changed upstream migration 1_Initial/);
      write(`${ROOT}Migrations/Initial.ts`, 'export default "initial";\n');
      write("apps/server/src/actionResume/ActionRunMigration.ts", 'export default "changed";\n');
      commit();
      assert.throws(check, /changed after release/);
      write(
        `${ROOT}LastCodeMigrations.ts`,
        featureRegistry.replace(
          "../actionResume/ActionRunMigration.ts",
          "../../../../scripts/outside.ts",
        ),
      );
      commit();
      assert.throws(check, /escapes server source/);
    }));

  it("accepts the stable SqlClient import while protecting released SQL and upstream code", () =>
    fixture((repo, git, write) => {
      const commit = () => {
        git("add", ".");
        git("commit", "-qm", "Fixture migration import relocation");
        return git("rev-parse", "HEAD");
      };
      const original = [
        'import * as Effect from "effect/Effect";',
        'import * as SqlClient from "effect/unstable/sql/SqlClient";',
        "",
        "export default Effect.gen(function* () {",
        "  const sql = yield* SqlClient.SqlClient;",
        "  yield* sql`ALTER TABLE example ADD COLUMN annotation_json TEXT`;",
        "  yield* sql`SELECT '",
        'import * as SqlClient from "effect/unstable/sql/SqlClient";',
        "'`;",
        "});",
        "",
      ].join("\n");
      write(`${ROOT}Migrations.ts`, registry(["Initial"]));
      write(`${ROOT}Migrations/Initial.ts`, original);
      const upstream = commit();
      write(`${ROOT}LastCodeMigrations.ts`, registry(["Annotation"], true));
      write(`${ROOT}Migrations/Annotation.ts`, original);
      write(`${ROOT}LegacyMigrationHistories.ts`, legacyHistories());
      write(`${ROOT}DatabaseMigrations.ts`, "// conversion\n");
      write(`${ROOT}DatabaseMigrations.test.ts`, "// upgrade fixtures\n");
      const previous = commit();
      const relocated = original.replace(
        '"effect/unstable/sql/SqlClient"',
        '"effect/sql/SqlClient"',
      );
      const check = () =>
        assertMigrationHistory({
          repoRoot: repo,
          candidateRef: "HEAD",
          upstreamRef: upstream,
          previousRef: previous,
        });
      write(`${ROOT}Migrations/Annotation.ts`, relocated);
      commit();
      assert.doesNotThrow(check);
      for (const changed of [
        relocated.replace("annotation_json TEXT", "annotation_json INTEGER"),
        relocated.replace("import * as SqlClient", "import * as OtherClient"),
        relocated.replace('"effect/sql/SqlClient"', '"effect/sql/OtherClient"'),
        relocated.replace('"effect/unstable/sql/SqlClient"', '"effect/sql/SqlClient"'),
        relocated.replace('"effect/Effect"', '"effect/OtherEffect"'),
      ]) {
        write(`${ROOT}Migrations/Annotation.ts`, changed);
        commit();
        assert.throws(check, /changed after release/);
      }
      write(`${ROOT}Migrations/Annotation.ts`, relocated);
      write(`${ROOT}Migrations/Initial.ts`, relocated);
      commit();
      assert.throws(check, /changed upstream migration/);
    }));

  it("reconstructs successive upstream checkpoints without renumbering LastCode migrations", () =>
    fixture((repo, git, write) => {
      const commit = (name: string) => {
        git("add", ".");
        git("commit", "-qm", name);
        return git("rev-parse", "HEAD");
      };
      const upstream = (names: ReadonlyArray<string>) => {
        write(`${ROOT}Migrations.ts`, registry(names));
        for (const name of names)
          write(`${ROOT}Migrations/${name}.ts`, `export default "${name}";\n`);
      };
      const downstream = (names = ["Annotation"]) => {
        write(`${ROOT}LastCodeMigrations.ts`, registry(names, true));
        for (const name of names)
          write(`${ROOT}Migrations/${name}.ts`, `export default "${name}";\n`);
        write(`${ROOT}LegacyMigrationHistories.ts`, legacyHistories());
        write(`${ROOT}DatabaseMigrations.ts`, "// legacy conversion and separate runners\n");
        write(`${ROOT}DatabaseMigrations.test.ts`, "// historical upgrade fixtures\n");
      };
      upstream(["Initial"]);
      const firstUpstream = commit("upstream A");
      downstream();
      const firstRelease = commit("patchset A");
      assertMigrationHistory({
        repoRoot: repo,
        candidateRef: firstRelease,
        upstreamRef: firstUpstream,
        previousRef: firstUpstream,
      });
      git("checkout", "--detach", firstUpstream);
      upstream(["Initial", "BranchPullRequest"]);
      const secondUpstream = commit("upstream B adds a migration");
      downstream();
      const secondRelease = commit("reconstruct patchsets B");
      assertMigrationHistory({
        repoRoot: repo,
        candidateRef: secondRelease,
        upstreamRef: secondUpstream,
        previousRef: firstRelease,
      });
      git("checkout", "--detach", secondUpstream);
      upstream(["Initial", "BranchPullRequest", "ActiveOrder"]);
      const thirdUpstream = commit("upstream C adds another migration");
      downstream(["Annotation", "Attention"]);
      const thirdRelease = commit("reconstruct patchsets C with new LastCode migration");
      assertMigrationHistory({
        repoRoot: repo,
        candidateRef: thirdRelease,
        upstreamRef: thirdUpstream,
        previousRef: secondRelease,
      });

      const check = () =>
        assertMigrationHistory({
          repoRoot: repo,
          candidateRef: "HEAD",
          upstreamRef: thirdUpstream,
          previousRef: secondRelease,
        });
      write(`${ROOT}LegacyMigrationHistories.ts`, legacyHistories("Changed"));
      commit("bad replay changes a recognized historical identity");
      assert.throws(check, /Legacy migration history .* removed or changed/);
      git("reset", "--hard", thirdRelease);
      write(
        `${ROOT}LegacyMigrationHistories.ts`,
        legacyHistories().replace("lastcode/build/released", "lastcode/build/other"),
      );
      commit("bad replay drops a recognized historical release");
      assert.throws(check, /Legacy migration history .* removed or changed/);
      git("reset", "--hard", thirdRelease);
      write(
        `${ROOT}LegacyMigrationHistories.ts`,
        legacyHistories(
          "Annotation",
          '{ source: "lastcode/build/additional", entries: [[43, "Attention"]] },',
        ),
      );
      commit("retain histories while recognizing another release");
      assert.doesNotThrow(check);
      git("reset", "--hard", thirdRelease);
      git("rm", `${ROOT}LegacyMigrationHistories.ts`);
      commit("bad replay drops historical registry");
      assert.throws(check);
      git("reset", "--hard", thirdRelease);
      write(`${ROOT}LastCodeMigrations.ts`, registry(["Attention"], true));
      commit("bad replay replaces a released identity");
      assert.throws(check, /removed, reordered, or reassigned/);
      git("reset", "--hard", thirdRelease);
      write(`${ROOT}Migrations/Annotation.ts`, "export default 'changed after shipping';\n");
      commit("bad replay changes a released migration");
      assert.throws(check, /changed after release/);
      git("reset", "--hard", thirdRelease);
      write(
        `${ROOT}Migrations.ts`,
        registry(["Initial", "BranchPullRequest", "ActiveOrder", "Annotation"]),
      );
      commit("bad replay mixes upstream and downstream numbering");
      assert.throws(check, /changed the upstream migration registry/);
      git("reset", "--hard", thirdRelease);
      write(`${ROOT}Migrations/BranchPullRequest.ts`, "export default 'skipped';\n");
      commit("bad replay replaces upstream implementation");
      assert.throws(check, /changed upstream migration/);
      git("reset", "--hard", thirdRelease);
      git("rm", `${ROOT}LastCodeMigrations.ts`);
      commit("bad replay drops separate LastCode registry");
      assert.throws(check);
      git("reset", "--hard", thirdRelease);
      git("rm", `${ROOT}DatabaseMigrations.test.ts`);
      commit("bad replay drops historical upgrade fixtures");
      assert.throws(check, /lost required migration conversion or upgrade tests/);
    }));
});
