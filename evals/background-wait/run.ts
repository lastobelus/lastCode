// oxlint-disable effecttsgo/global-console -- The eval harness prints an offline run plan.
import * as NodeUtil from "node:util";

import { cases, taskPrompt, type Scenario } from "./cases.ts";
import { positive } from "./paths.ts";
import { fixtureGuidance, wrapperWaitInstruction } from "./project.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "dry-run": { type: "boolean" },
    model: { type: "string" },
    effort: { type: "string" },
    case: { type: "string" },
    "duration-scale": { type: "string", default: "1" },
  },
});
const { model, effort } = values;
if (!values["dry-run"] || !model) {
  throw new Error(
    "Usage: run.ts --dry-run --model MODEL [--case ID[,ID...]] [--effort LEVEL] [--duration-scale N]. Start live samples in isolated LastCode threads.",
  );
}
const scale = positive(values["duration-scale"], "duration-scale", false);
const selected = values.case?.split(",") ?? cases.map(({ id }) => id);
if (new Set(selected).size !== selected.length) throw new Error("Duplicate case id.");
const chosen: Scenario[] = selected.map((id) => {
  const scenario = cases.find((entry) => entry.id === id);
  if (!scenario) throw new Error(`Unknown case: ${id}`);
  return scenario;
});
console.log(
  JSON.stringify(
    {
      model,
      effort,
      waitInstruction: wrapperWaitInstruction(),
      cases: chosen.map((scenario) => ({
        id: scenario.id,
        fixtureSeconds: Math.max(1, Math.round(scenario.seconds * scale)),
        expectedStages: scenario.stages ?? 1,
        delegated: scenario.delegated === true,
        guidanceBytes: Buffer.byteLength(fixtureGuidance(scenario)),
        prompt: taskPrompt(scenario, model, effort),
      })),
    },
    null,
    2,
  ),
);
