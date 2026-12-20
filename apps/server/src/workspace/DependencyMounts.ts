import * as HostProcess from "@t3tools/shared/HostProcess";
import { readMountPoints } from "@t3tools/shared/nativeMountPoints";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export { containsMount } from "@t3tools/shared/nativeMountPoints";

/** Fresh mount inventory, replaceable by isolated service tests without mounting anything. */
export class MountPoints extends Context.Reference<Effect.Effect<ReadonlyArray<string> | null>>(
  "t3/workspace/DependencyMountPoints",
  {
    defaultValue: Effect.fn("defaultValue")(function* () {
      const platform = yield* HostProcess.Platform;
      return yield* Effect.tryPromise({
        try: () => readMountPoints(platform),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
    }),
  },
) {}
