import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Acquisition from "./WorkspaceAcquisition.ts";

const fixtureLayer = (
  acquire: Acquisition.WorkspaceAcquisition["Service"]["acquire"],
  shared: boolean,
) =>
  Layer.effect(
    Acquisition.WorkspaceAcquisition,
    Effect.gen(function* () {
      const service = yield* Acquisition.WorkspaceAcquisition;
      yield* service.install(acquire, shared ? { tryActive: acquire } : undefined);
      return service;
    }),
  ).pipe(Layer.provide(Acquisition.layer));

export const layerWith = (acquire: Acquisition.WorkspaceAcquisition["Service"]["acquire"]) =>
  fixtureLayer(acquire, false);

export const layer = fixtureLayer(
  (input) => Effect.succeed({ path: input.path, branch: null, restored: false }),
  true,
);
