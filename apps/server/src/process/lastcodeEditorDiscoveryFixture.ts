import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

export function isolateEditorDiscovery(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string | undefined,
): FileSystem.FileSystem {
  if (home === undefined) return fileSystem;

  const root = path.resolve(home);
  const isFixturePath = (candidate: string) => {
    const resolved = path.resolve(candidate);
    return resolved === root || resolved.startsWith(`${root}${path.sep}`);
  };

  // Discovery enumerates app bundles and probes fixed executable paths outside HOME.
  return {
    ...fileSystem,
    readDirectory: (directory, options) =>
      isFixturePath(directory) ? fileSystem.readDirectory(directory, options) : Effect.succeed([]),
    stat: (file) =>
      isFixturePath(file)
        ? fileSystem.stat(file)
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: file,
            }),
          ),
  };
}
