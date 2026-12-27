import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { VcsStatusLocalResult, VcsStatusRemoteResult } from "@t3tools/contracts/git";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as AutoPullStatus from "./AutoPullStatus.ts";

it.effect.skipIf(!symlinksSupported)(
  "records pulls, branch skips, and failed fetches for the configured workspace",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const checkout = path.join(root, "repo");
      const workspace = path.join(root, "repo-link");
      yield* fs.makeDirectory(checkout);
      yield* fs.symlink(checkout, workspace);
      const normalizedCheckout = yield* fs.realPath(checkout);

      const defaultBranch: VcsStatusLocalResult = {
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: true,
        refName: "main",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      };
      let localStatus = defaultBranch;
      let remoteStatus: VcsStatusRemoteResult = {
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 2,
        pr: null,
      };
      let pullCalls = 0;
      let fetchState: GitVcsDriver.GitStatusFetchState = "fetched";
      const statusStore = AutoPullStatus.make();
      const broadcasterLayer = VcsStatusBroadcaster.layer.pipe(
        Layer.provide(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
        Layer.provide(Layer.succeed(AutoPullStatus.AutoPullStatus, statusStore)),
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: (cwd) => Effect.succeed(cwd === workspace),
          }),
        ),
        Layer.provide(
          AutoPullStatus.layerFetchState.pipe(
            Layer.provide(
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                statusFetchState: (cwd) =>
                  Effect.sync(() => {
                    assert.equal(cwd, normalizedCheckout);
                    return fetchState;
                  }),
              }),
            ),
          ),
        ),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () => Effect.succeed(localStatus),
            currentBranch: () => Effect.succeed(localStatus.refName),
            readStatusRefreshRefs: () => Effect.succeed("refs"),
            readRefSnapshot: () => Effect.succeed("refs"),
            remoteStatus: () => Effect.succeed(remoteStatus),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            autoPullDefaultBranch: () =>
              Effect.sync(() => {
                pullCalls += 1;
                remoteStatus = { ...remoteStatus, behindCount: 0 };
                return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
              }),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus(workspace);
        assert.equal(pullCalls, 1);
        const pulled = yield* statusStore.get(workspace);
        assert.equal(pulled?.result, "pulled");
        assert.isString(pulled?.lastSuccessAt);

        yield* TestClock.adjust("1 second");
        localStatus = { ...defaultBranch, isDefaultRef: false, refName: "feature/topic" };
        yield* broadcaster.refreshStatus(workspace);
        const skipped = yield* statusStore.get(workspace);
        assert.equal(skipped?.result, "skipped");
        assert.equal(skipped?.reason, "on branch feature/topic, not the default branch");
        assert.equal(skipped?.lastSuccessAt, pulled?.lastSuccessAt);
        assert.equal(pullCalls, 1);

        yield* TestClock.adjust("1 second");
        localStatus = defaultBranch;
        fetchState = "failed";
        yield* broadcaster.refreshStatus(workspace);
        const unfetched = yield* statusStore.get(workspace);
        assert.equal(unfetched?.result, "failed");
        assert.equal(unfetched?.reason, AutoPullStatus.AUTO_PULL_FETCH_FAILED);
        assert.equal(unfetched?.lastSuccessAt, pulled?.lastSuccessAt);
        assert.equal(pullCalls, 1);
      }).pipe(Effect.provide(broadcasterLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
