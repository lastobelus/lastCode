import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import { DesktopUpdateStateSchema } from "@t3tools/contracts/ipc";
import { LASTCODE_DESKTOP_DISTRIBUTION } from "@t3tools/shared/desktopDistribution";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import * as LastCodeLocalUpdates from "./LastCodeLocalUpdates.ts";
import { flushCallbacks, makeHarness, type UpdatesHarnessOptions } from "./updatesTestHarness.ts";

const encodeUpdateState = Schema.encodeEffect(DesktopUpdateStateSchema);

// Subscribes before emitting, so the state the emit publishes is the one awaited, not a scheduler yield.
const nextPublishedState = (emit: () => void) =>
  Effect.gen(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    const { changes } = yield* updates.subscribe;
    const published = yield* Stream.runHead(changes).pipe(Effect.forkChild);
    emit();
    yield* Fiber.join(published);
    return yield* updates.getState;
  });

describe("DesktopUpdates", () => {
  it.effect("keeps an available local build actionable during a checkpoint request", () => {
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: (_version, requestCheckpoint) =>
        Effect.succeed({
          schemaVersion: 2,
          checkpointRequested: requestCheckpoint ?? false,
          status: "available",
          checkpointTag: "lastcode/checkpoint/v1.2.4-nightly.20260814.1090",
          availableVersion: "1.2.4-nightly.20260814.1090",
          releaseNotes: {
            lastCode: { status: "known", items: ["An available change"], omittedItems: 0 },
            upstream: { groups: [], omittedGroups: 0 },
          },
        }),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const available = yield* updates.getState;
        const requested = yield* updates.check("checkpoint-request");
        assert.equal(requested.state.status, "available");
        assert.equal(requested.state.availableVersion, available.availableVersion);
        assert.deepEqual(requested.state.releaseNotes, available.releaseNotes);
        assert.include(requested.state.message ?? "", "Checkpoint requested");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
  it.effect("keeps requested checkpoints pending until a later inspection", () => {
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: (_version, requestCheckpoint) =>
        Effect.succeed(
          requestCheckpoint
            ? { schemaVersion: 2, status: "checkpoint-requested" }
            : {
                schemaVersion: 2,
                checkpointRequested: false,
                status: "up-to-date",
                checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1089",
                availableVersion: "1.2.3-nightly.20260814.1089",
              },
        ),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const configured = yield* updates.getState;
        yield* TestClock.adjust(Duration.millis(1));
        const requested = yield* updates.check("checkpoint-request");
        assert.equal(requested.state.status, "idle");
        assert.include(requested.state.message ?? "", "Checkpoint requested");
        // Requesting a checkpoint inspected nothing, so the last successful check stands.
        assert.isDefined(configured.checkSucceededAt);
        assert.equal(requested.state.checkSucceededAt, configured.checkSucceededAt);
        const inspected = yield* updates.check("poll");
        assert.equal(inspected.state.status, "up-to-date");
        assert.isNull(inspected.state.message);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
  it.effect(
    "finds a fresh release on repeated manual checks and clears a stale check error",
    () => {
      let inspectionAttempt = 0;
      const harness = makeHarness({
        localNightliesEnabled: true,
        localInspect: (_version, requestCheckpoint) => {
          inspectionAttempt += 1;
          if (inspectionAttempt === 1) {
            return Effect.fail(
              new LastCodeLocalUpdates.LastCodeLocalUpdateError({
                operation: "inspect",
                message: "Checkpoint service unavailable",
              }),
            );
          }
          return Effect.succeed(
            inspectionAttempt === 2
              ? {
                  schemaVersion: 2 as const,
                  status: "up-to-date" as const,
                  checkpointRequested: requestCheckpoint ?? false,
                  checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1089",
                  availableVersion: "1.2.3-nightly.20260814.1089",
                }
              : {
                  schemaVersion: 2 as const,
                  status: "available" as const,
                  checkpointRequested: requestCheckpoint ?? false,
                  checkpointTag: "lastcode/revision/v1.2.3-nightly.20260814.1089.1",
                  availableVersion: "1.2.3-nightly.20260814.1089.1",
                  releaseNotes: {
                    lastCode: { status: "known" as const, items: [], omittedItems: 0 },
                    upstream: { groups: [], omittedGroups: 0 },
                  },
                },
          );
        },
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.equal((yield* updates.getState).errorContext, "check");
          const recovered = yield* updates.check("checkpoint-request");
          assert.isTrue(recovered.checkpointRequested);
          assert.equal(recovered.state.status, "idle");
          assert.isNull(recovered.state.errorContext);
          assert.include(recovered.state.message ?? "", "Checkpoint requested");
          const discovered = yield* updates.check("checkpoint-request");
          assert.isTrue(discovered.checkpointRequested);
          assert.equal(discovered.state.status, "available");
          assert.equal(discovered.state.availableVersion, "1.2.3-nightly.20260814.1089.1");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("requests checkpoints only for explicit local checks", () => {
    const requests: boolean[] = [];
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: (_version, requestCheckpoint) =>
        Effect.sync(() => {
          requests.push(requestCheckpoint ?? false);
          return {
            schemaVersion: 2 as const,
            checkpointRequested: false,
            status: "up-to-date" as const,
            checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1089",
            availableVersion: "1.2.3-nightly.20260814.1089",
          };
        }),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.ok(requests.length > 0);
        assert.isTrue(requests.every((requested) => !requested));
        requests.length = 0;
        for (const reason of [
          "checkpoint-request",
          "web-ui",
          "menu",
          "poll",
          "startup",
          "remote-update",
          "channel-change",
        ]) {
          const result = yield* updates.check(reason);
          assert.isTrue(result.checked);
        }
        assert.deepEqual(requests, [true, false, false, false, false, false, false]);
        yield* updates.setShowAndInstallLocalNightlies(false);
        requests.length = 0;
        yield* updates.check("web-ui");
        assert.deepEqual(requests, []);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("reports checkpoint request failures as retryable check errors", () => {
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: (_version, requestCheckpoint) =>
        requestCheckpoint
          ? Effect.fail(
              new LastCodeLocalUpdates.LastCodeLocalUpdateError({
                operation: "inspect",
                message: "Could not request checkpoint.",
              }),
            )
          : Effect.succeed({
              schemaVersion: 2,
              checkpointRequested: false,
              status: "up-to-date",
              checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1089",
              availableVersion: "1.2.3-nightly.20260814.1089",
            }),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const result = yield* updates.check("checkpoint-request");
        assert.equal(result.error, "Could not request checkpoint.");
        assert.equal(result.state.status, "error");
        assert.equal(result.state.errorContext, "check");
        assert.include(result.state.message ?? "", "Could not request checkpoint.");
        const retry = yield* updates.check("poll");
        assert.notEqual(retry.state.status, "error");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each(["available", "downloaded", "failed-build", "failed-install"] as const)(
    "preserves update actions after a checkpoint request fails (%s)",
    (priorKind) => {
      const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
      const availableVersion = "1.2.4-nightly.20260814.1089.1";
      const build = {
        schemaVersion: 1 as const,
        status: "built" as const,
        checkpointTag,
        outputDir: "/tmp/local-package",
        manifestPath: "/tmp/local-package/build-manifest.json",
        dmgPath: "/tmp/local-package/LastCode.dmg",
        dmgSha256: "a".repeat(64),
      };
      let buildAttempts = 0;
      let installAttempts = 0;
      let handoffCommitted = false;
      const harness = makeHarness({
        localNightliesEnabled: true,
        localInspect: (_version, requestCheckpoint) =>
          requestCheckpoint
            ? Effect.fail(
                new LastCodeLocalUpdates.LastCodeLocalUpdateError({
                  operation: "inspect",
                  message: "Could not request checkpoint.",
                }),
              )
            : Effect.succeed({
                schemaVersion: 2,
                status: "available",
                checkpointRequested: false,
                checkpointTag,
                availableVersion,
                releaseNotes: {
                  lastCode: { status: "known", items: ["Test fix"], omittedItems: 0 },
                  upstream: { groups: [], omittedGroups: 0 },
                },
              }),
        localBuildEffect: (_checkpointTag, onProgress) =>
          Effect.gen(function* () {
            buildAttempts += 1;
            if (priorKind === "failed-build" && buildAttempts === 1) {
              if (onProgress) {
                yield* onProgress({ phase: "Building DMG", percent: 94, errorKind: "packaging" });
              }
              return yield* new LastCodeLocalUpdates.LastCodeLocalUpdateError({
                operation: "build",
                message: "Packaging failed",
              });
            }
            return build;
          }),
        localPrepareInstall: () => {
          installAttempts += 1;
          return priorKind === "failed-install" && installAttempts === 1
            ? Effect.fail(
                new LastCodeLocalUpdates.LastCodeLocalUpdateError({
                  operation: "install",
                  message: "Install preflight failed",
                }),
              )
            : Effect.succeed({
                commit: Effect.sync(() => {
                  handoffCommitted = true;
                }),
                cancel: Effect.void,
              });
        },
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.equal((yield* updates.getState).status, "available");
          if (priorKind !== "available") {
            const downloaded = yield* updates.download;
            assert.isTrue(downloaded.accepted);
            assert.equal(downloaded.completed, priorKind !== "failed-build");
          }
          if (priorKind === "failed-install") {
            yield* updates.install;
          }
          const prior = yield* updates.getState;
          assert.equal(prior.availableVersion, availableVersion);
          assert.deepEqual(prior.releaseNotes[0]?.items, ["Test fix"]);
          if (priorKind === "failed-build") {
            assert.equal(prior.status, "error");
            assert.equal(prior.errorContext, "download");
            assert.equal(prior.localBuildFailure?.errorKind, "packaging");
            assert.equal(prior.message, "Packaging failed");
          } else if (priorKind === "failed-install") {
            assert.equal(prior.status, "downloaded");
            assert.equal(prior.errorContext, "install");
            assert.equal(prior.message, "Install preflight failed");
          } else {
            assert.equal(prior.status, priorKind);
          }
          yield* TestClock.adjust(Duration.millis(1));
          const requested = yield* updates.check("checkpoint-request");
          assert.isTrue(requested.checked);
          assert.isFalse(requested.checkpointRequested);
          assert.equal(requested.error, "Could not request checkpoint.");
          assert.notEqual(requested.state.checkedAt, prior.checkedAt);
          assert.isDefined(prior.checkSucceededAt);
          assert.deepEqual(
            { ...requested.state, checkedAt: prior.checkedAt },
            { ...prior, refreshFailure: "Could not request checkpoint." },
          );
          assert.deepEqual(yield* updates.getState, requested.state);

          if (priorKind === "available" || priorKind === "failed-build") {
            const downloaded = yield* updates.download;
            assert.isTrue(downloaded.completed);
          }
          assert.equal(buildAttempts, priorKind === "failed-build" ? 2 : 1);
          yield* updates.install;
          assert.isTrue(handoffCommitted);
          assert.deepEqual(harness.localInstallArgs().at(-1), {
            dmgPath: build.dmgPath,
            dmgSha256: build.dmgSha256,
            expectedVersion: availableVersion,
          });
          assert.deepEqual(harness.installEvents(), [
            ...(priorKind === "failed-install" ? ["prepare-install"] : []),
            "prepare-install",
            "stop-backend",
            "destroy-windows",
            "quit-app",
          ]);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it("maps local sections, unavailable provenance, and overflow summaries", () => {
    assert.deepEqual(
      DesktopUpdates.mapLastCodeLocalReleaseNotes({
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag: "lastcode/checkpoint/v1.2.4-nightly.20260814.1090",
        availableVersion: "1.2.4-nightly.20260814.1090",
        releaseNotes: {
          lastCode: {
            status: "known",
            items: ["feat(lastcode): new workflow"],
            omittedItems: 2,
          },
          upstream: {
            groups: [
              {
                version: "1.2.4-nightly.20260814.1090",
                isTarget: true,
                items: ["fix(web): newest upstream fix"],
                omittedItems: 1,
              },
              {
                version: "1.2.4-nightly.20260814.1089",
                isTarget: false,
                items: ["fix(server): earlier upstream fix"],
                omittedItems: 0,
              },
            ],
            omittedGroups: 3,
          },
        },
      }),
      [
        {
          version: "1.2.4-nightly.20260814.1090",
          heading: "LastCode changes",
          release: { tag: "lastcode/checkpoint/v1.2.4-nightly.20260814.1090" },
          items: ["feat(lastcode): new workflow"],
          totalItems: 3,
          summaries: ["…and 2 more LastCode changes"],
        },
        {
          version: "1.2.4-nightly.20260814.1090",
          heading: "Upstream changes",
          release: { upstream: true },
          items: ["fix(web): newest upstream fix"],
          totalItems: 2,
          summaries: ["…and 1 more change"],
        },
        {
          version: "1.2.4-nightly.20260814.1089",
          heading: "Upstream changes in 1.2.4-nightly.20260814.1089",
          release: { upstream: true },
          items: ["fix(server): earlier upstream fix"],
          totalItems: 1,
          summaries: ["3 older nightlies not shown"],
        },
      ],
    );
    assert.deepEqual(
      DesktopUpdates.mapLastCodeLocalReleaseNotes({
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag: "lastcode/revision/v1.2.4-nightly.20260814.1090.1",
        availableVersion: "1.2.4-nightly.20260814.1090.1",
        releaseNotes: {
          lastCode: { status: "known", items: [], omittedItems: 0 },
          upstream: { groups: [], omittedGroups: 0 },
        },
      }),
      [],
    );
    assert.deepEqual(
      DesktopUpdates.mapLastCodeLocalReleaseNotes({
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag: "lastcode/checkpoint/v1.2.4-nightly.20260814.1090",
        availableVersion: "1.2.4-nightly.20260814.1090",
        releaseNotes: {
          lastCode: { status: "unavailable" },
          upstream: { groups: [], omittedGroups: 0 },
        },
      }),
      [
        {
          version: "1.2.4-nightly.20260814.1090",
          heading: "LastCode changes",
          release: { tag: "lastcode/checkpoint/v1.2.4-nightly.20260814.1090" },
          items: [],
          totalItems: 0,
          summaries: ["Couldn’t determine changes from this installed build."],
        },
      ],
    );
  });

  it.effect("updates dpkg-owned Linux installs but leaves repackaged copies off", () =>
    Effect.gen(function* () {
      const linuxState = (options: UpdatesHarnessOptions) =>
        Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const desktopState = yield* DesktopState.DesktopState;
            yield* updates.configure;
            return {
              state: yield* updates.getState,
              canInstallUpdates: yield* Ref.get(desktopState.canInstallUpdates),
            };
          }),
        ).pipe(Effect.provide(makeHarness({ platform: "linux", ...options }).layer));

      const listed = yield* linuxState({
        packageType: "deb\n",
        dpkgFileList: "/usr/share/doc/t3code\n/opt/T3 Code/t3code\n",
      });
      assert.equal(listed.state.status, "idle");
      assert.isTrue(listed.canInstallUpdates);

      const deb = yield* linuxState({ packageType: "deb\n", dpkgSearchFinds: true });
      assert.equal(deb.state.status, "idle");
      assert.isTrue(deb.canInstallUpdates);

      const repackaged = yield* linuxState({
        packageType: "deb\n",
        dpkgFileList: "/opt/T3 Code (Nightly)/t3code\n",
      });
      assert.equal(repackaged.state.status, "disabled");
      assert.isFalse(repackaged.canInstallUpdates);

      const unmarked = yield* linuxState({ dpkgSearchFinds: true });
      assert.equal(unmarked.state.status, "disabled");
      assert.isFalse(unmarked.canInstallUpdates);
    }),
  );

  it.effect("checks an extracted AppImage without allowing a local or remote install", () => {
    const harness = makeHarness({
      platform: "linux",
      extractedAppImage: true,
      beforeSetUpdateChannel: Effect.void,
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const desktop = yield* DesktopState.DesktopState;
        assert.isFalse(yield* Ref.get(desktop.canInstallUpdates));
        assert.isTrue((yield* updates.check("menu")).checked);
        const offer = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4" }),
        );
        assert.equal(offer.status, "manual");
        assert.equal(offer.availableVersion, "1.2.4");
        assert.isFalse(offer.enabled);
        assert.isFalse((yield* updates.download).accepted);
        assert.isFalse((yield* updates.install).accepted);
        assert.equal(harness.downloadCount(), 0);
        assert.equal(harness.quitAndInstalls(), 0);
        const withdrawn = yield* nextPublishedState(() => harness.emit("update-not-available", {}));
        assert.equal(withdrawn.status, "up-to-date");
        assert.isNull(withdrawn.availableVersion);

        // A manual install only saves the track. There is no guarded reinstall or release floor.
        yield* updates.setChannel("nightly");
        const nightly = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-nightly.20261213.1" }),
        );
        assert.equal(nightly.status, "manual");
        assert.equal(nightly.channel, "nightly");
        assert.isFalse(harness.checkAllowedDowngrade.at(-1));
        const none = yield* nextPublishedState(() => harness.emit("update-not-available", {}));
        assert.equal(none.status, "up-to-date");
      }),
    ).pipe(Effect.provide(harness.layer));
  });

  it.effect("builds an opted-in local revision without staging it through electron-updater", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspection: {
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag,
        availableVersion: "1.2.4-nightly.20260814.1089.1",
        releaseNotes: {
          lastCode: {
            status: "known",
            items: ["feat(lastcode): local update"],
            omittedItems: 0,
          },
          upstream: { groups: [], omittedGroups: 0 },
        },
      },
      localBuild: {
        schemaVersion: 1,
        status: "built",
        checkpointTag,
        outputDir: "/tmp/lastcode-local-build",
        manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
        dmgPath: "/tmp/lastcode-local-build/LastCode-1.2.4.dmg",
        dmgSha256: "a".repeat(64),
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const available = yield* updates.getState;
        assert.equal(available.source, "lastcode-local");
        assert.equal(available.status, "available");
        assert.deepEqual(available.releaseNotes[0]?.items, ["feat(lastcode): local update"]);
        assert.equal(available.releaseNotes[0]?.heading, "LastCode changes");

        const result = yield* updates.download;
        assert.isTrue(result.accepted);
        assert.isTrue(result.completed);
        yield* flushCallbacks;

        const downloaded = yield* updates.getState;
        assert.equal(downloaded.status, "downloaded");
        assert.equal(downloaded.downloadedVersion, "1.2.4-nightly.20260814.1089.1");
        assert.deepEqual(harness.feedUrls(), [
          { provider: "generic", url: "http://localhost:4141" },
        ]);
        assert.deepEqual(harness.installEvents(), []);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers an externally built package for installation without rebuilding", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const version = "1.2.4-nightly.20260814.1089.1";
    const dmgPath = "/tmp/lastcode-local-build/LastCode.dmg";
    const dmgSha256 = "a".repeat(64);
    let builds = 0;
    let packagePresent = true;
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: () =>
        Effect.succeed({
          schemaVersion: 2,
          checkpointRequested: false,
          status: "available",
          checkpointTag,
          availableVersion: version,
          releaseNotes: {
            lastCode: { status: "known", items: ["Test fix"], omittedItems: 0 },
            upstream: { groups: [], omittedGroups: 0 },
          },
          build: packagePresent
            ? {
                schemaVersion: 1,
                status: "built",
                checkpointTag,
                outputDir: "/tmp/lastcode-local-build",
                manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
                dmgPath,
                dmgSha256,
              }
            : undefined,
        }),
      localBuildEffect: () => {
        builds += 1;
        return Effect.die("Unexpected rebuild");
      },
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.downloadedVersion, version);
        assert.deepEqual(state.releaseNotes[0]?.items, ["Test fix"]);
        assert.deepEqual(harness.installEvents(), []);
        packagePresent = false;
        yield* updates.check("test-package-removed");
        const missing = yield* updates.getState;
        assert.equal(missing.status, "available");
        assert.isNull(missing.downloadedVersion);
        packagePresent = true;
        yield* updates.check("test-package-restored");
        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.equal(builds, 0);
        assert.deepEqual(harness.localInstallArgs(), [
          { dmgPath, dmgSha256, expectedVersion: version },
        ]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves typed local build diagnostics after progress", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const targetVersion = "1.2.4-nightly.20260814.1089.1";
    const buildError = "packaging failed: disk image is invalid";
    let buildAttempts = 0;
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: (_version, requestCheckpoint) =>
        Effect.succeed({
          schemaVersion: 2,
          checkpointRequested: requestCheckpoint ?? false,
          status: "available",
          checkpointTag,
          availableVersion: targetVersion,
          releaseNotes: {
            lastCode: { status: "known", items: [], omittedItems: 0 },
            upstream: { groups: [], omittedGroups: 0 },
          },
        }),
      localBuildEffect: (_checkpointTag, onProgress) =>
        Effect.gen(function* () {
          buildAttempts += 1;
          if (onProgress) {
            yield* onProgress({ phase: "Building DMG", percent: 94, errorKind: "packaging" });
          }
          if (buildAttempts === 1) {
            return yield* new LastCodeLocalUpdates.LastCodeLocalUpdateError({
              operation: "build",
              message: buildError,
            });
          }
          return {
            schemaVersion: 1,
            status: "built",
            checkpointTag,
            outputDir: "/tmp/lastcode-local-build",
            manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
            dmgPath: "/tmp/lastcode-local-build/LastCode-1.2.4.dmg",
            dmgSha256: "a".repeat(64),
          };
        }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const result = yield* updates.download;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);

        const failed = yield* updates.getState;
        assert.equal(failed.status, "error");
        assert.equal(failed.message, buildError);
        assert.equal(failed.localBuildProgress?.phase, "Building DMG");
        assert.equal(failed.localBuildFailure?.errorKind, "packaging");

        const requested = yield* updates.check("checkpoint-request");
        assert.deepEqual({ ...requested.state, checkedAt: failed.checkedAt }, failed);

        const retry = yield* updates.download;
        assert.isTrue(retry.accepted);
        assert.isTrue(retry.completed);
        assert.equal(buildAttempts, 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers a completed external package after an in-app build fails", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const availableVersion = "1.2.4-nightly.20260814.1089.1";
    const build = {
      schemaVersion: 1 as const,
      status: "built" as const,
      checkpointTag,
      outputDir: "/tmp/completed-external-package",
      manifestPath: "/tmp/completed-external-package/build-manifest.json",
      dmgPath: "/tmp/completed-external-package/LastCode.dmg",
      dmgSha256: "a".repeat(64),
    };
    let completedExternally = false;
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspect: (_version, requestCheckpoint) =>
        Effect.succeed({
          schemaVersion: 2,
          status: "available",
          checkpointTag,
          availableVersion,
          checkpointRequested: requestCheckpoint ?? false,
          ...(completedExternally ? { build } : {}),
          releaseNotes: {
            lastCode: { status: "known", items: [], omittedItems: 0 },
            upstream: { groups: [], omittedGroups: 0 },
          },
        }),
      localBuildEffect: () =>
        Effect.fail(
          new LastCodeLocalUpdates.LastCodeLocalUpdateError({
            operation: "build",
            message: "In-app build failed",
          }),
        ),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isFalse((yield* updates.download).completed);
        assert.equal((yield* updates.getState).errorContext, "download");
        completedExternally = true;
        const inspected = yield* updates.check("poll");
        assert.isFalse(inspected.checkpointRequested);
        assert.equal(inspected.state.status, "downloaded");
        assert.equal(inspected.state.downloadedVersion, availableVersion);
        assert.isNull(inspected.state.localBuildFailure);
        const installed = yield* updates.install;
        assert.isTrue(installed.accepted);
        assert.equal(harness.localInstallArgs()[0]?.dmgPath, build.dmgPath);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("hands the exact local DMG to the helper before stopping backends and quitting", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const dmgPath = "/tmp/lastcode-local-build/LastCode-1.2.4.dmg";
    const dmgSha256 = "b".repeat(64);
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspection: {
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag,
        availableVersion: "1.2.4-nightly.20260814.1089.1",
        releaseNotes: {
          lastCode: { status: "known", items: [], omittedItems: 0 },
          upstream: { groups: [], omittedGroups: 0 },
        },
      },
      localBuild: {
        schemaVersion: 1,
        status: "built",
        checkpointTag,
        outputDir: "/tmp/lastcode-local-build",
        manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
        dmgPath,
        dmgSha256,
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.download;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.deepEqual(harness.localInstallArgs(), [
          {
            dmgPath,
            dmgSha256,
            expectedVersion: "1.2.4-nightly.20260814.1089.1",
          },
        ]);
        assert.deepEqual(harness.installEvents(), [
          "prepare-install",
          "stop-backend",
          "commit-handoff",
          "destroy-windows",
          "quit-app",
        ]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each(["available", "no-tags"] as const)(
    "preserves install diagnostics and retry after a checkpoint request (%s)",
    (inspectionKind) => {
      const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
      const availableVersion = "1.2.4-nightly.20260814.1089.1";
      const build = {
        schemaVersion: 1 as const,
        status: "built" as const,
        checkpointTag,
        outputDir: "/tmp/local-package",
        manifestPath: "/tmp/local-package/build-manifest.json",
        dmgPath: "/tmp/local-package/LastCode.dmg",
        dmgSha256: "a".repeat(64),
      };
      let attempts = 0;
      const harness = makeHarness({
        localNightliesEnabled: true,
        localInspect: (_version, requestCheckpoint) =>
          Effect.succeed(
            requestCheckpoint && inspectionKind === "no-tags"
              ? { schemaVersion: 2, status: "checkpoint-requested" }
              : {
                  schemaVersion: 2,
                  status: "available",
                  checkpointTag,
                  availableVersion,
                  build,
                  checkpointRequested: requestCheckpoint ?? false,
                  releaseNotes: {
                    lastCode: { status: "known", items: [], omittedItems: 0 },
                    upstream: { groups: [], omittedGroups: 0 },
                  },
                },
          ),
        localPrepareInstall: () =>
          ++attempts === 1
            ? Effect.fail(
                new LastCodeLocalUpdates.LastCodeLocalUpdateError({
                  operation: "install",
                  message: "Install preflight failed",
                }),
              )
            : Effect.succeed({ commit: Effect.void, cancel: Effect.void }),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.isFalse((yield* updates.install).completed);
          const failed = yield* updates.getState;
          assert.equal(failed.status, "downloaded");
          assert.equal(failed.errorContext, "install");
          const requested = yield* updates.check("checkpoint-request");
          assert.isTrue(requested.checkpointRequested);
          assert.deepEqual({ ...requested.state, checkedAt: failed.checkedAt }, failed);
          const retried = yield* updates.install;
          assert.isTrue(retried.accepted);
          assert.equal(attempts, 2);
          assert.deepEqual(harness.installEvents(), [
            "prepare-install",
            "prepare-install",
            "stop-backend",
            "destroy-windows",
            "quit-app",
          ]);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("keeps the current app usable when local install preflight fails", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspection: {
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag,
        availableVersion: "1.2.4-nightly.20260814.1089.1",
        releaseNotes: {
          lastCode: { status: "known", items: [], omittedItems: 0 },
          upstream: { groups: [], omittedGroups: 0 },
        },
      },
      localBuild: {
        schemaVersion: 1,
        status: "built",
        checkpointTag,
        outputDir: "/tmp/lastcode-local-build",
        manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
        dmgPath: "/tmp/lastcode-local-build/LastCode-1.2.4.dmg",
        dmgSha256: "c".repeat(64),
      },
      localPrepareInstall: () =>
        Effect.fail(
          new LastCodeLocalUpdates.LastCodeLocalUpdateError({
            operation: "install",
            message: "Install preflight failed.",
          }),
        ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.download;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installEvents(), ["prepare-install"]);
        const failed = yield* updates.getState;
        assert.equal(failed.status, "downloaded");
        assert.equal(failed.errorContext, "install");
        assert.equal(failed.message, "Install preflight failed.");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("cancels the handoff and restores running backends when shutdown fails", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspection: {
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag,
        availableVersion: "1.2.4-nightly.20260814.1089.1",
        releaseNotes: {
          lastCode: { status: "known", items: [], omittedItems: 0 },
          upstream: { groups: [], omittedGroups: 0 },
        },
      },
      localBuild: {
        schemaVersion: 1,
        status: "built",
        checkpointTag,
        outputDir: "/tmp/lastcode-local-build",
        manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
        dmgPath: "/tmp/lastcode-local-build/LastCode-1.2.4.dmg",
        dmgSha256: "d".repeat(64),
      },
      backends: [
        { desiredRunning: true },
        { desiredRunning: true, stop: Effect.die(new Error("backend stop failed")) },
        { desiredRunning: false },
      ],
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.download;
        yield* updates.install;

        assert.isFalse(yield* Ref.get(desktopState.quitting));
        const installEvents = harness.installEvents();
        assert.equal(installEvents[0], "prepare-install");
        assert.include(installEvents, "stop-backend");
        assert.include(installEvents, "stop-backend-2");
        assert.include(installEvents, "cancel-handoff");
        assert.include(installEvents, "start-backend");
        assert.include(installEvents, "start-backend-2");
        assert.notInclude(installEvents, "start-backend-3");
        assert.isBelow(
          installEvents.indexOf("cancel-handoff"),
          installEvents.indexOf("start-backend"),
        );
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores running backends when committing the handoff fails", () => {
    const checkpointTag = "lastcode/revision/v1.2.4-nightly.20260814.1089.1";
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspection: {
        schemaVersion: 2,
        checkpointRequested: false,
        status: "available",
        checkpointTag,
        availableVersion: "1.2.4-nightly.20260814.1089.1",
        releaseNotes: {
          lastCode: { status: "known", items: [], omittedItems: 0 },
          upstream: { groups: [], omittedGroups: 0 },
        },
      },
      localBuild: {
        schemaVersion: 1,
        status: "built",
        checkpointTag,
        outputDir: "/tmp/lastcode-local-build",
        manifestPath: "/tmp/lastcode-local-build/build-manifest.json",
        dmgPath: "/tmp/lastcode-local-build/LastCode-1.2.4.dmg",
        dmgSha256: "e".repeat(64),
      },
      backends: [{ desiredRunning: true }, { desiredRunning: true }],
      localPrepareInstall: () =>
        Effect.succeed({
          commit: Effect.fail(
            new LastCodeLocalUpdates.LastCodeLocalUpdateError({
              operation: "install",
              message: "Could not transfer local install ownership.",
            }),
          ),
          cancel: Effect.void,
        }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.download;
        yield* updates.install;

        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.include(harness.installEvents(), "start-backend");
        assert.include(harness.installEvents(), "start-backend-2");
        const failed = yield* updates.getState;
        assert.equal(failed.status, "downloaded");
        assert.equal(failed.errorContext, "install");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps hosted installs on electron-updater", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.deepEqual(harness.localInstallArgs(), []);
        assert.deepEqual(harness.installEvents(), ["stop-backend", "squirrel-install"]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores hosted updates immediately when local nightlies are disabled", () => {
    const harness = makeHarness({
      localNightliesEnabled: true,
      localInspection: {
        schemaVersion: 2,
        checkpointRequested: false,
        status: "up-to-date",
        checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1089",
        availableVersion: "1.2.3-nightly.20260814.1089",
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const local = yield* updates.getState;
        assert.equal(local.source, "lastcode-local");
        assert.equal(local.channel, "nightly");

        const settings = yield* updates.setShowAndInstallLocalNightlies(false);
        const hosted = yield* updates.getState;

        assert.isFalse(settings.showAndInstallLocalNightlies);
        assert.equal(hosted.source, "hosted");
        assert.equal(hosted.channel, "latest");
        assert.isTrue(hosted.enabled);
        assert.equal(harness.checkCount(), 1);
        assert.deepEqual(harness.feedUrls().at(-1), {
          provider: "generic",
          url: "http://localhost:4141",
        });
        assert.deepEqual(harness.differentialDownloadValues(), [false, false]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("serializes disabling local nightlies with an active checkpoint inspection", () =>
    Effect.gen(function* () {
      const inspectionStarted = yield* Deferred.make<void>();
      const releaseInspection = yield* Deferred.make<void>();
      let blockInspection = false;
      const inspection = {
        schemaVersion: 2 as const,
        checkpointRequested: false,
        status: "up-to-date" as const,
        checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1089",
        availableVersion: "1.2.3-nightly.20260814.1089",
      };
      const harness = makeHarness({
        localNightliesEnabled: true,
        localInspect: () =>
          blockInspection
            ? Deferred.succeed(inspectionStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInspection)),
                Effect.as(inspection),
              )
            : Effect.succeed(inspection),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          blockInspection = true;

          const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
          yield* Deferred.await(inspectionStarted);
          const toggleFiber = yield* updates
            .setShowAndInstallLocalNightlies(false)
            .pipe(Effect.forkScoped);

          yield* Deferred.succeed(releaseInspection, undefined);
          yield* Fiber.join(checkFiber);
          const settings = yield* Fiber.join(toggleFiber);
          const state = yield* updates.getState;

          assert.isFalse(settings.showAndInstallLocalNightlies);
          assert.equal(state.source, "hosted");
          assert.isTrue(state.enabled);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("re-checks an offered update without announcing it again", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        const offeredStates = harness.sentStates.length;

        yield* updates.check("poll");
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, offeredStates);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        const downloadedStates = harness.sentStates.length;

        const result = yield* updates.check("poll");
        assert.isTrue(result.checked);

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, downloadedStates);

        const unchangedState = yield* updates.getState;
        assert.equal(unchangedState.status, "downloaded");
        assert.equal(unchangedState.downloadedVersion, "1.2.4");
        assert.deepEqual(unchangedState.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(unchangedState.omittedReleaseCount, 0);

        const nextResult = yield* updates.check("poll");
        assert.isTrue(nextResult.checked);

        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.5");
        assert.isNull(state.downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer when the feed has no update", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.check("poll");
        harness.emit("update-not-available");
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.availableVersion, "1.2.4");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 0);
        assert.equal(state.downloadPercent, 100);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("downloads on startup and refreshes in the background without installing", () => {
    let version = "1.2.4";
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version })),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");

        yield* TestClock.adjust("59 minutes");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("1 minute");
        assert.equal(harness.checkCount(), 2);
        assert.equal(harness.downloadCount(), 1);

        version = "1.2.5";
        harness.emit("resume");
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 3);
        assert.equal(harness.downloadCount(), 2);
        assert.equal((yield* updates.getState).downloadedVersion, version);
        assert.deepEqual(harness.installSteps, []);

        version = "1.2.6";
        assert.isTrue((yield* updates.install).accepted);
        assert.equal(harness.checkCount(), 3);
        assert.equal(harness.downloadCount(), 2);
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([
    ["on a metered network", { metered: true }],
    ["on a machine that is not always on", { alwaysOn: false }],
  ] as const)("offers but does not download in the background %s", ([, options]) => {
    const harness = makeHarness({
      ...options,
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.4" })),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        harness.emit("resume");
        yield* TestClock.adjust("1 hour");
        assert.equal(harness.checkCount(), 3);
        assert.equal(harness.downloadCount(), 0);
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");

        assert.isTrue((yield* updates.download).completed);
        assert.equal(harness.downloadCount(), 1);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("limits retries for alternating failed offers across restarts", () => {
    let version = "1.2.4";
    const harness = makeHarness({
      platform: "win32",
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version })),
      downloadUpdate: Effect.fail(
        new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
          channel: "latest",
          cause: new Error("Invalid signature"),
        }),
      ),
    });
    const wake = (offer: string) =>
      Effect.gen(function* () {
        version = offer;
        harness.emit("resume");
        yield* TestClock.adjust("15 seconds");
      });
    const startup = Effect.gen(function* () {
      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* TestClock.adjust("15 seconds");
      assert.equal((yield* updates.getState).status, "available");
      return updates;
    });
    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* startup;
          yield* wake("1.2.4");
          yield* wake("1.2.5");
          yield* wake("1.2.4");
          assert.equal(harness.checkCount(), 4);
          assert.equal(harness.downloadCount(), 2);
        }),
      ).pipe(Effect.provide(harness.layer));

      // Rebuild the service with the same files, as on a relaunch.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* startup;
          assert.equal(harness.downloadCount(), 2);
          yield* TestClock.adjust("23 hours");
          assert.equal(harness.downloadCount(), 2);
          yield* TestClock.adjust("1 hour");
          assert.equal(harness.downloadCount(), 3);
          yield* TestClock.adjust("25 hours");
          assert.equal(harness.downloadCount(), 3);
          assert.isTrue((yield* updates.getState).canRetry);
          assert.isFalse((yield* updates.download).completed);
          assert.equal(harness.downloadCount(), 4);
          yield* wake("1.2.6");
          assert.equal(harness.downloadCount(), 5);
        }),
      ).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer()));
  });

  it.effect("retries an interrupted transfer after a day without installing", () => {
    const version = "1.2.4";
    const harness = makeHarness({
      platform: "win32",
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version })),
      downloadUpdate: Effect.suspend(() =>
        harness.downloadCount() === 1
          ? Effect.never
          : Effect.sync(() => harness.emit("update-downloaded", { version })),
      ),
    });
    const startup = Effect.gen(function* () {
      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* TestClock.adjust("15 seconds");
      return updates;
    });
    return Effect.gen(function* () {
      yield* Effect.scoped(startup).pipe(Effect.provide(harness.layer));
      assert.equal(harness.downloadCount(), 1);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* startup;
          assert.equal(harness.downloadCount(), 1);
          yield* TestClock.adjust("24 hours");
          assert.equal(harness.downloadCount(), 2);
          assert.equal((yield* updates.getState).downloadedVersion, version);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      ).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer()));
  });

  it.effect("keeps an offered update and retries once when a poll fails", () => {
    let online = true;
    const harness = makeHarness({
      checkForUpdates: Effect.suspend(() =>
        online
          ? Effect.void
          : Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: null,
                cause: new Error("net::ERR_INTERNET_DISCONNECTED"),
              }),
            ),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;

        online = false;
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.4");
        assert.isNull(state.message);
        assert.lengthOf(state.releaseNotes, 1);

        online = true;
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.checkCount(), 2);
        assert.equal(harness.downloadCount(), 1);
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.checkCount(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([
    { action: "download", offer: "update-available", found: "1.2.5", accepted: true },
    { action: "install", offer: "update-downloaded", found: "1.2.5", accepted: false },
  ] as const)(
    "a $action waiting out a refresh check acts on what it found ($found)",
    ({ action, offer, found, accepted }) =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = makeHarness({
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
            // electron-updater emits the check's outcome before its promise resolves.
            Effect.andThen(
              Effect.sync(() => {
                if (found !== null) harness.emit("update-available", { version: found });
              }),
            ),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            harness.emit(offer, { version: "1.2.4" });
            yield* flushCallbacks;

            const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);
            const actionFiber = yield* updates[action].pipe(Effect.forkScoped);
            yield* flushCallbacks;

            yield* Deferred.succeed(releaseCheck, undefined);
            assert.isTrue((yield* Fiber.join(checkFiber)).checked);
            assert.equal((yield* Fiber.join(actionFiber)).accepted, accepted);
            const state = yield* updates.getState;
            assert.equal(state.availableVersion, found ?? "1.2.4");
            if (action === "download") assert.equal(state.status, "downloading");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect("preserves a queued installer after a background updater error", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-not-available")),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        harness.emit("error", new Error("background updater failure"));
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "error");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.isNull(state.errorContext);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isNull(result.state.message);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("logs the redacted cause of a rejected update check", () => {
    const cause = Object.assign(
      new Error("request failed for https://user:secret@example.com/update?token=secret"),
      { code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" },
    );
    const updaterError = new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
      channel: null,
      cause,
    });
    const harness = makeHarness({ checkForUpdates: Effect.fail(updaterError) });
    const loggedAnnotations: Array<Record<string, unknown>> = [];
    const logger = Logger.make(({ fiber }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      if (annotations.errorTag === "ElectronUpdaterCheckForUpdatesError") {
        loggedAnnotations.push(annotations);
      }
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* updates.check("manual");

        const state = yield* updates.getState;
        const loggedAnnotation = loggedAnnotations.at(-1);
        assert.isDefined(loggedAnnotation);
        assert.equal(loggedAnnotation.errorTag, "ElectronUpdaterCheckForUpdatesError");
        assert.isNull(loggedAnnotation.channel);
        assert.equal(
          loggedAnnotation.cause,
          "Error [ERR_UPDATER_LATEST_VERSION_NOT_FOUND]: request failed for [redacted URL]",
        );
        assert.notProperty(loggedAnnotation, "error");
        assert.notInclude(Object.values(loggedAnnotation).map(String).join(" "), "secret");
        assert.equal(
          state.message,
          "Electron updater failed to check for updates on channel default.",
        );
        assert.notInclude(state.message ?? "", "secret");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestClock.layer(),
          harness.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("downloads the newest release published since the last check", () => {
    // electron-updater downloads the release its last checkForUpdates found.
    let published = "1.2.4";
    let lastChecked: string | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => {
        lastChecked = published;
        harness.emit("update-available", { version: published });
      }),
      downloadUpdate: Effect.sync(() => {
        harness.emit("update-downloaded", { version: lastChecked });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");

        published = "1.2.5";
        const result = yield* updates.download;
        yield* flushCallbacks;
        assert.isTrue(result.completed);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.5");
        const checks = harness.checkCount();
        yield* TestClock.adjust("5 seconds");
        assert.isTrue((yield* updates.install).accepted);
        assert.equal(harness.checkCount(), checks);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("installs the retained download when a stale feed offers an older release", () => {
    let published: string | null = "1.2.5";
    let installedVersion: string | null | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
      quitAndInstall: Effect.sync(() => {
        installedVersion = harness.sentStates.at(-1)?.downloadedVersion;
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;

        published = "1.2.4";
        yield* TestClock.adjust("2 minutes");
        const checks = harness.checkCount();
        const result = yield* updates.installPrepared("1.2.5");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 1);
        assert.equal(harness.checkCount(), checks);
        assert.equal(installedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("requires fresh confirmation when cache recovery downloads another release", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.5" })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* nextPublishedState(() =>
          harness.emit("update-downloaded", { version: "1.2.4", downloadedFile: "/cache/update" }),
        );
        harness.deletedFiles.add("/cache/update");
        const result = yield* updates.installPrepared("1.2.4");
        assert.equal(result.state.downloadedVersion, "1.2.5");
        assert.isFalse(result.accepted);
        assert.equal(harness.quitAndInstalls(), 0);
        assert.isTrue((yield* updates.installPrepared("1.2.5")).accepted);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("an install whose archive is gone waits out a running check and downloads again", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
          Effect.andThen(Effect.sync(() => harness.emit("update-available", { version: "1.2.4" }))),
        ),
        downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.4" })),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* nextPublishedState(() =>
            harness.emit("update-downloaded", {
              version: "1.2.4",
              downloadedFile: "/cache/update",
            }),
          );
          harness.deletedFiles.add("/cache/update");

          const check = yield* updates.check("poll").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);
          const install = yield* updates.install.pipe(Effect.forkScoped);
          yield* flushCallbacks;
          yield* Deferred.succeed(releaseCheck, undefined);
          yield* Fiber.join(check);

          assert.isTrue((yield* Fiber.join(install)).accepted);
          assert.equal(harness.downloadCount(), 1);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("restores download state and permits retry after interruption", () =>
    Effect.gen(function* () {
      const actionStarted = yield* Deferred.make<void>();
      let disableDifferentialCalls = 0;
      const harness = makeHarness({
        setDisableDifferentialDownload: Effect.suspend(() => {
          disableDifferentialCalls += 1;
          if (disableDifferentialCalls === 1) {
            return Effect.void;
          }
          if (disableDifferentialCalls === 2) {
            return Deferred.succeed(actionStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          return Effect.void;
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;

          const downloadFiber = yield* updates.download.pipe(Effect.forkScoped);
          yield* Deferred.await(actionStarted);
          yield* Fiber.interrupt(downloadFiber);

          const interruptedState = yield* updates.getState;
          assert.equal(interruptedState.status, "available");
          assert.isNull(interruptedState.message);

          const retry = yield* updates.download;
          assert.isTrue(retry.accepted);
          assert.isTrue(retry.completed);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("marks the backend stop for an install as an update restart", () => {
    let markersAtStop: ReadonlyArray<string> = [];
    let inProgressAtStop: string | undefined;
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        markersAtStop = [...harness.updateRestartMarkers];
        inProgressAtStop = harness.updateInProgressMarker();
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(markersAtStop, [
          environment.path.join(environment.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE),
        ]);
        // SSH launchers wait on this until the replacement backend publishes its runtime.
        assert.deepEqual(JSON.parse(inProgressAtStop ?? "null"), {
          startedAt: 1_000,
          expiresAt: 61_000,
        });
        assert.isDefined(harness.updateInProgressMarker());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("flags an install that did not apply and keeps the flag through checks", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        assert.isDefined(harness.previousInstallRecord());

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.notAppliedVersion, "1.2.4");
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.downloadCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #52086 a launch while the Windows installer was still running flagged a failure
  it.effect("waits for a recent install to finish before flagging it as not applied", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
      installRecord: JSON.stringify({
        fromVersion: "1.2.3",
        targetVersion: "1.2.4",
        startedAt: 1_000,
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(31_000);
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isDefined(harness.previousInstallRecord());

        yield* TestClock.adjust("5 minutes");
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        assert.equal(harness.downloadCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #19291 an install that did apply was still flagged as not applied
  it.effect("does not flag an install that applied", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.2", targetVersion: "1.2.3" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isUndefined(harness.previousInstallRecord());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each(["staged", "failed", "error event"] as const)(
    "overlaps native preparation with backend stop and waits before committing or recovering (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const stopping = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const staged = yield* Deferred.make<void>();
        const harness = makeHarness({
          stopBackend: Deferred.succeed(stopping, undefined).pipe(
            Effect.andThen(Deferred.await(stopped)),
          ),
          prepareInstall: Effect.gen(function* () {
            yield* Deferred.await(stopping);
            const cause = new Error("Squirrel rejected the archive");
            if (outcome === "failed") harness.emit("error", cause);
            yield* Deferred.succeed(staged, undefined);
            if (outcome === "failed") {
              return yield* new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
                channel: "latest",
                isSilent: true,
                isForceRunAfter: true,
                cause,
              });
            }
          }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* nextPublishedState(() =>
              harness.emit("update-downloaded", { version: "1.2.4" }),
            );
            const installing = yield* updates.install.pipe(Effect.forkChild);
            yield* Deferred.await(staged);
            if (outcome === "error event") harness.emit("error", new Error("Installer failed"));
            assert.notInclude(harness.installSteps, "startBackend");
            assert.equal(harness.quitAndInstalls(), 0);
            yield* Deferred.succeed(stopped, undefined);
            yield* Fiber.join(installing);
            if (outcome !== "staged") {
              assert.deepEqual(harness.installSteps, ["closeSshTunnels", "startBackend"]);
              assert.equal((yield* updates.getState).errorContext, "install");
              assert.isUndefined(harness.updateInProgressMarker());
            } else {
              assert.equal(harness.quitAndInstalls(), 1);
            }
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  // regression: #20103 Squirrel.Mac renamed the app on a channel switch and could not relaunch it
  it.effect("keeps the installed macOS app name when installing an update", () => {
    const harness = makeHarness();
    const statePath = `/tmp/t3-desktop-updates-home-${process.pid}/Library/Caches/${LASTCODE_DESKTOP_DISTRIBUTION.appId}.ShipIt/ShipItState.plist`;
    const staged = {
      targetBundleURL: "file:///Applications/LastCode.app/",
      launchAfterInstallation: false,
    };
    harness.files.set(statePath, JSON.stringify({ ...staged, useUpdateBundleName: true }));

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.install;
        assert.equal(harness.quitAndInstalls(), 1);
        assert.deepEqual(JSON.parse(harness.files.get(statePath) ?? ""), {
          ...staged,
          useUpdateBundleName: false,
        });
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps windows and restarts backends when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.equal(
          result.state.message,
          "Electron updater failed to quit and install the update on channel latest (silent: true, force run after: true). Error: installer refused",
        );
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, [
          "closeSshTunnels",
          "quitAndInstall",
          "startBackend",
        ]);
        assert.equal(harness.updateRestartMarkers.size, 0);
        assert.isUndefined(harness.updateInProgressMarker());
        assert.equal(harness.installRecords.size, 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores only desired-running instances after an installer error event", () => {
    const starts: string[] = [];
    const stops: string[] = [];
    const makeInstance = (id: DesktopBackendPool.BackendInstanceId, initiallyRunning: boolean) => {
      let desiredRunning = initiallyRunning;
      return {
        id,
        label: Effect.succeed(id),
        currentConfig: Effect.succeedNone,
        start: Effect.sync(() => {
          starts.push(id);
          desiredRunning = true;
        }),
        stop: () =>
          Effect.sync(() => {
            stops.push(id);
            desiredRunning = false;
          }),
        snapshot: Effect.sync(() => ({
          desiredRunning,
          ready: false,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        })),
        waitForReady: () => Effect.succeed(true),
      } satisfies DesktopBackendPool.DesktopBackendInstance;
    };
    const primary = makeInstance(DesktopBackendPool.PRIMARY_INSTANCE_ID, false);
    const wsl = makeInstance(DesktopBackendPool.BackendInstanceId("wsl:default"), true);
    const harness = makeHarness({ backendInstances: [primary, wsl] });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.sameMembers(stops, [primary.id, wsl.id]);
        assert.isFalse((yield* wsl.snapshot).desiredRunning);
        const { changes } = yield* updates.subscribe;
        const recovered = yield* Stream.runHead(changes).pipe(Effect.forkChild);
        yield* flushCallbacks;
        harness.emit("error", new Error("native installer refused"));
        const failed = Option.getOrThrow(yield* Fiber.join(recovered));
        assert.equal(failed.errorContext, "install");
        assert.equal(
          failed.message,
          "Desktop updater install operation reported an error. Error: native installer refused",
        );

        assert.deepEqual(starts, [wsl.id]);
        assert.isFalse((yield* primary.snapshot).desiredRunning);
        assert.isTrue((yield* wsl.snapshot).desiredRunning);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("persists channel changes through the settings service", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("nightly");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "nightly");
        assert.equal(persistedSettings.updateChannel, "nightly");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, true);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("ignores a finished download from a track it no longer follows", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const configured = yield* updates.getState;
        yield* TestClock.adjust(Duration.millis(1));
        // A backed-out switch's download keeps reporting progress until it finishes.
        harness.emit("download-progress", { percent: 40 });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4-nightly.20261027.1" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.downloadedVersion, null);
        assert.notEqual(state.status, "downloading");
        // The finished download inspected nothing, so it is not a fresher check.
        assert.equal(state.checkSucceededAt, configured.checkSucceededAt);
        assert.equal(state.refreshFailure, configured.refreshFailure);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers older releases only to checks that leave the running build's track", () => {
    const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const before = harness.checkAllowedDowngrade.length;
        yield* updates.setChannel("nightly");
        yield* updates.setChannel("latest");
        yield* updates.check("remote-update", { allowDowngrade: true });

        // Back on its own Stable track the build never needs an older release.
        assert.deepEqual(harness.checkAllowedDowngrade.slice(before), [true, false, true]);
        assert.isFalse(harness.allowDowngrade());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers nothing below a track switch's checked release", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-nightly.20261027.1",
      beforeSetUpdateChannel: Effect.void,
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });

        harness.emit("update-available", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);
        harness.emit("update-downloaded", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).downloadedVersion);

        harness.emit("update-available", { version: "1.2.3" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.3");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps a track switch's older release offered through later polls", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-nightly.20261027.1",
      alwaysOn: false,
      beforeSetUpdateChannel: Effect.void,
      // The updater offers an older release only while downgrades are allowed.
      checkForUpdates: Effect.sync(() => {
        if (harness.allowDowngrade()) harness.emit("update-available", { version: "1.2.3" });
        else harness.emit("update-not-available");
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("15 seconds");
        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.3");

        const checks = harness.checkCount();
        yield* TestClock.adjust("1 hour");
        assert.equal(harness.checkCount(), checks + 1);
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.3");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps a saved Nightly track across a restart without crossing on its own", () => {
    // A Stable build whose switch to Nightly was refused before the app quit; its floor is gone.
    const harness = makeHarness({ savedChannel: "nightly" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");
        const state = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-nightly.20261027.1" }),
        );
        assert.equal(state.channel, "nightly");
        assert.isNull(state.availableVersion);
        assert.equal(state.status, "error");
        assert.equal(state.errorContext, "check");
        assert.isTrue(state.canRetry);
        assert.deepEqual(state.trackMismatch, { buildChannel: "latest" });
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});

describe("describeUpdateErrorCause", () => {
  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];

    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });
});

describe("DesktopUpdates under a managed policy", () => {
  const message = "Example Corp manages T3 Code updates.";
  const managed = (
    policy: Partial<DesktopUpdatePolicy.UpdatePolicy>,
  ): DesktopUpdatePolicy.UpdatePolicy => ({
    ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
    message,
    ...policy,
  });

  it.effect("never checks when updates are off", () => {
    const harness = makeHarness({ policy: managed({ mode: "off" }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const state = yield* updates.getState;
        assert.equal(state.status, "disabled");
        assert.equal(state.message, message);
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.deepEqual(yield* updates.disabledReason, Option.some(message));
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.listenerCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("updates from the administrator's feed", () => {
    const harness = makeHarness({
      // Any user can set the mock flag; it must not redirect a managed feed.
      env: { T3CODE_DESKTOP_MOCK_UPDATES: "true" },
      policy: managed({ feedUrl: "https://updates.example.com/t3code" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).status, "idle");
        assert.deepEqual(harness.feedUrls(), [
          { provider: "generic", url: "https://updates.example.com/t3code" },
        ]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("refuses the nightly channel without nightly", () => {
    const harness = makeHarness({ policy: managed({ allowNightly: false }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* updates.setChannel("nightly").pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelManagedError");
        assert.equal((yield* updates.getState).channel, "latest");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("holds a nightly install until its user switches to stable", () => {
    const harness = makeHarness({
      appVersion: "1.2.3-nightly.20261028.1",
      // A managed app ignores the mock feed, so give it a real one.
      policy: managed({ allowNightly: false, feedUrl: "https://updates.example.com/t3code" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const held = yield* updates.getState;
        assert.equal(held.channel, "nightly");
        assert.equal(held.status, "disabled");
        assert.include(held.message ?? "", message);
        assert.isTrue(held.channelBlockedByPolicy);
        assert.isTrue((yield* encodeUpdateState(held)).channelBlockedByPolicy);
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.equal(harness.checkCount(), 0);

        const stable = yield* updates.setChannel("latest");
        assert.equal(stable.channel, "latest");
        assert.isTrue(stable.enabled);
        assert.isUndefined(stable.channelBlockedByPolicy);
        assert.equal(harness.checkCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});
