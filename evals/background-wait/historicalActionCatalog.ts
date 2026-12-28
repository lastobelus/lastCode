// Tool names recorded by the original rollout's catalog probe.
export type ActionCatalogCheck = "verified" | "mismatch" | "unverified";

const recoveryTools = ["inspect_action_run", "resume_interrupted_action"];
const launchTools = [
  "list_project_actions",
  "run_project_action_and_resume",
  "discard_interrupted_action",
];

export function checkActionCatalog(
  names: readonly string[] | undefined,
  launchDisabled: boolean,
): ActionCatalogCheck {
  if (names === undefined) return "unverified";
  const listed = new Set(names.map((name) => name.split("__").at(-1)));
  return recoveryTools.every((name) => listed.has(name)) &&
    launchTools.every((name) => listed.has(name) !== launchDisabled)
    ? "verified"
    : "mismatch";
}
