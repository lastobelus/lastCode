import * as ActionResume from "../actionResume/ActionResume.ts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";
import { actionScenarios } from "./DelegatedCompletionDelivery.actionScenarios.testkit.ts";
import { startActionSource } from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { makeActionTerminal } from "./DelegatedCompletionDelivery.actionTerminal.testkit.ts";
import { exerciseAction } from "./DelegatedCompletionDelivery.actionLaunch.testkit.ts";
import { assertActionShutdown } from "./DelegatedCompletionDelivery.actionEndings.testkit.ts";

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect.each(actionScenarios.map((scenario) => [scenario.name, scenario] as const))(
    "keeps the %s task open across a real Action launch and result",
    ([, scenario]) =>
      Effect.gen(function* () {
        const fixture = yield* startActionSource(scenario);
        const terminal = yield* makeActionTerminal(fixture);
        yield* exerciseAction(fixture, terminal).pipe(
          Effect.provide(ActionResume.layer.pipe(Layer.provide(terminal.dependencies))),
          Effect.scoped,
        );
        if (scenario.ending === "shutdown") yield* assertActionShutdown(fixture, terminal);
      }),
  );
});
