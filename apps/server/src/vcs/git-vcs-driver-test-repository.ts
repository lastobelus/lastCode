// oxlint-disable effecttsgo/node-builtin-import -- The fixture cleanup removes its temporary repository.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { afterAll } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

export const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});

export const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
export const makeTmpDir = Effect.fn("GitVcsDriverTest.makeTmpDir")(function* (
  prefix = "git-vcs-driver-test-",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
});

export const writeTextFile = Effect.fn("GitVcsDriverTest.writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const filePath = pathService.join(cwd, relativePath);
  yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

export const git = Effect.fn("GitVcsDriverTest.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({
    operation: "GitVcsDriver.test.git",
    cwd,
    args,
    ...(env ? { env } : {}),
    timeoutMs: 10_000,
  });
  return result.stdout.trim();
});

const commitInitialRepo = Effect.fn("GitVcsDriverTest.commitInitialRepo")(function* (
  cwd: string,
  initArgs: ReadonlyArray<string> = [],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  yield* git(cwd, ["init", ...initArgs]);
  // Newer Git detaches auto-maintenance after commit; its lock file would race the template copy.
  yield* fileSystem.writeFileString(
    pathService.join(cwd, ".git", "config"),
    "\n[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
    { flag: "a" },
  );
  yield* writeTextFile(cwd, "README.md", "# test\n");
  yield* git(cwd, ["add", "."]);
  yield* git(cwd, ["commit", "-m", "initial commit"]);
});

export function createInitialRepositoryFixture() {
  // Copy a prepared repository for each test and remove the template when the file finishes.
  let repoTemplate: string | undefined;
  afterAll(() => {
    if (repoTemplate) NodeFS.rmSync(repoTemplate, { recursive: true, force: true });
  });

  return Effect.fn("GitVcsDriverTest.initRepoWithCommit")(function* (cwd: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    // Git commits whatever already sits in cwd, so only an empty one can take the shared copy.
    const empty =
      !(yield* fileSystem.exists(cwd)) || (yield* fileSystem.readDirectory(cwd)).length === 0;
    if (empty) {
      if (!repoTemplate) {
        const template = yield* fileSystem.makeTempDirectory({
          prefix: "git-vcs-driver-template-",
        });
        yield* commitInitialRepo(template);
        repoTemplate = template;
      }
      yield* fileSystem.copy(repoTemplate, cwd);
    } else {
      yield* commitInitialRepo(cwd);
    }
    const head = yield* fileSystem.readFileString(pathService.join(cwd, ".git", "HEAD"));
    return { initialBranch: head.trim().replace(/^ref: refs\/heads\//, "") };
  });
}
