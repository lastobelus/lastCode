import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "./config.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerSettingsModule from "./serverSettings.ts";
import {
  serverSettingsTestServices,
  layerServerSettings,
  decodeServerSettingsJson,
} from "./serverSettings.testkit.ts";

it.layer(serverSettingsTestServices)("server settings", (it) => {
  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const linkedSettingsPath = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linkedSettingsPath, config.settingsPath);

      yield* service.updateSettings({ responseStreamingMode: "paragraph" });

      assert.equal(yield* fs.readLink(config.settingsPath), linkedSettingsPath);
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(linkedSettingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });

      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "paragraph" }`,
      });
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Kilo",
          config: { agentId: "kilo", distribution: "auto" },
        },
      });

      const afterProviderSave = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(afterProviderSave.responseStreamingMode, "paragraph");
      assert.equal(afterProviderSave.providerInstances[instanceId]?.displayName, "Kilo");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("buffers changes after a subscription is acquired but before it is consumed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;

        yield* serverSettings.updateSettings({
          addProjectBaseDirectory: "~/next",
        });

        const firstChange = yield* changes.pipe(Stream.runHead, Effect.timeout("1 second"));
        assert.equal(Option.getOrUndefined(firstChange)?.addProjectBaseDirectory, "~/next");
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
});

it.live("reloads a symlinked settings file after its target directory is replaced", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(
      path.join(active, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );
    yield* fs.remove(config.settingsPath, { force: true });
    yield* fs.symlink(path.join(active, "settings.json"), config.settingsPath);
    yield* service.start;
    const changes = yield* service.subscribeChanges;

    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn", "defaultAutoPull": true }`,
    );
    yield* fs.rename(active, path.join(dotfiles, "previous"));
    yield* fs.rename(restored, active);

    const restoredSettings = yield* changes.pipe(
      Stream.filter((settings) => settings.defaultAutoPull),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(restoredSettings));

    yield* fs.writeFileString(
      path.join(active, "settings.json"),
      `{ "responseStreamingMode": "paragraph" }`,
    );

    const reloaded = yield* changes.pipe(
      Stream.filter((settings) => settings.responseStreamingMode === "paragraph"),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(reloaded));
  }).pipe(
    Effect.scoped,
    // @effect-diagnostics-next-line multipleEffectProvide:off -- the settings layer reads the Node services provided below.
    Effect.provide(layerServerSettings()),
    Effect.provide(serverSettingsTestServices),
  ),
);

it.effect("starts with symlinked settings when the settings directory watch fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let settingsDirectory: string | undefined;
    const watchFailure = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      description: "No file watches available.",
    });
    const failingFileSystem = FileSystem.FileSystem.of({
      ...fs,
      watch: (directory, options) =>
        directory === settingsDirectory ? Stream.fail(watchFailure) : fs.watch(directory, options),
    });
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      settingsDirectory = path.dirname(config.settingsPath);
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const target = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(target, config.settingsPath);

      yield* service.start;

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(serverSettingsTestServices)),
);

it.effect("publishes edits made before the restored settings watch is registered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    const target = path.join(active, "settings.json");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(target, `{ "responseStreamingMode": "turn" }`);
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );

    const replaced = yield* Deferred.make<void>();
    const registering = yield* Deferred.make<void>();
    const allowRegistration = yield* Deferred.make<void>();
    const debounceScheduled = yield* Deferred.make<void>();
    const clock = yield* Clock.Clock;
    const debounceDuration = Duration.millis(100);
    const initialIdentity = yield* fs.stat(active);
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            // Drive replacement through the parent event alone, even if the probe runs.
            stat: (entry) => (entry === active ? Effect.succeed(initialIdentity) : fs.stat(entry)),
            watch: (directory, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (directory === dotfiles) {
                    options?.onReady?.();
                    return Stream.fromEffect(Deferred.await(replaced)).pipe(
                      Stream.as({ _tag: "Create", path: "active" } as const),
                      Stream.concat(Stream.never),
                    );
                  }
                  // Drive only the target replacement, without native notifications from startup.
                  if (directory === active && (yield* Deferred.isDone(replaced))) {
                    yield* Deferred.succeed(registering, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  options?.onReady?.();
                  return Stream.never;
                }),
              ),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.symlink(target, config.settingsPath);
      yield* service.start;
      const changes = yield* service.subscribeChanges;

      yield* fs.rename(active, path.join(dotfiles, "previous"));
      yield* fs.rename(restored, active);
      yield* Deferred.succeed(replaced, undefined);
      yield* Deferred.await(registering);
      yield* service.withSettingsSnapshot(() => Effect.void);
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* Deferred.succeed(allowRegistration, undefined);
      yield* Deferred.await(debounceScheduled);
      yield* TestClock.adjust(debounceDuration);

      const published = yield* changes.pipe(Stream.runHead);
      assert.equal(Option.getOrThrow(published).responseStreamingMode, "paragraph");
    }).pipe(
      Effect.provide(settingsLayer),
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          Duration.toMillis(duration) === Duration.toMillis(debounceDuration)
            ? Effect.gen(function* () {
                // Confirm the timer is on the test clock before advancing it.
                const timer = yield* Effect.forkChild(clock.sleep(duration), {
                  startImmediately: true,
                });
                yield* Deferred.succeed(debounceScheduled, undefined);
                yield* Fiber.join(timer);
              })
            : clock.sleep(duration),
      }),
    );
  }).pipe(Effect.provide(serverSettingsTestServices)),
);
