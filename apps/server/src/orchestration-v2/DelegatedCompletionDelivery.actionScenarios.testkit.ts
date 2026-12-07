export interface ActionScenario {
  readonly name: string;
  readonly owner: "original" | "later" | "remote";
  readonly ending:
    | "finish"
    | "watch"
    | "task-cancel"
    | "stop-before"
    | "stop-after"
    | "stop-before-write"
    | "reservation-failure"
    | "disposed"
    | "settled"
    | "independent"
    | "discard"
    | "archive"
    | "shutdown"
    | "provider-loss"
    | "held"
    | "nested";
  readonly cancelRace?: {
    readonly timing: "before-read" | "during-dispatch";
    readonly continuation: "queued" | "starting";
  };
}

export const actionScenarios: ReadonlyArray<ActionScenario> = [
  { name: "original", owner: "original", ending: "finish" },
  { name: "original-watch", owner: "original", ending: "watch" },
  { name: "later", owner: "later", ending: "finish" },
  {
    name: "original-race-queued-task-cancel",
    owner: "original",
    ending: "task-cancel",
    cancelRace: { timing: "during-dispatch", continuation: "queued" },
  },
  {
    name: "original-race-starting-task-cancel",
    owner: "original",
    ending: "task-cancel",
    cancelRace: { timing: "during-dispatch", continuation: "starting" },
  },
  {
    name: "original-before-read-queued-task-cancel",
    owner: "original",
    ending: "task-cancel",
    cancelRace: { timing: "before-read", continuation: "queued" },
  },
  {
    name: "original-before-read-starting-task-cancel",
    owner: "original",
    ending: "task-cancel",
    cancelRace: { timing: "before-read", continuation: "starting" },
  },
  { name: "original-task-cancel", owner: "original", ending: "task-cancel" },
  { name: "later-task-cancel", owner: "later", ending: "task-cancel" },
  { name: "original-stop-before", owner: "original", ending: "stop-before" },
  { name: "later-stop-before", owner: "later", ending: "stop-before" },
  { name: "original-stop-after", owner: "original", ending: "stop-after" },
  { name: "later-stop-after", owner: "later", ending: "stop-after" },
  { name: "original-stop-before-write", owner: "original", ending: "stop-before-write" },
  { name: "later-stop-before-write", owner: "later", ending: "stop-before-write" },
  { name: "original-reservation-failure", owner: "original", ending: "reservation-failure" },
  { name: "later-reservation-failure", owner: "later", ending: "reservation-failure" },
  { name: "remote", owner: "remote", ending: "finish" },
  { name: "remote-reservation-failure", owner: "remote", ending: "reservation-failure" },
  { name: "remote-disposed", owner: "remote", ending: "disposed" },
  { name: "remote-settled", owner: "remote", ending: "settled" },
  { name: "remote-independent", owner: "remote", ending: "independent" },
  { name: "original-discard", owner: "original", ending: "discard" },
  { name: "later-discard", owner: "later", ending: "discard" },
  { name: "remote-discard", owner: "remote", ending: "discard" },
  { name: "original-archive", owner: "original", ending: "archive" },
  { name: "later-archive", owner: "later", ending: "archive" },
  { name: "original-shutdown", owner: "original", ending: "shutdown" },
  { name: "later-shutdown", owner: "later", ending: "shutdown" },
  { name: "remote-shutdown", owner: "remote", ending: "shutdown" },
  { name: "original-provider-loss", owner: "original", ending: "provider-loss" },
  { name: "later-provider-loss", owner: "later", ending: "provider-loss" },
  { name: "original-held", owner: "original", ending: "held" },
  { name: "later-held", owner: "later", ending: "held" },
  { name: "original-nested", owner: "original", ending: "nested" },
  { name: "later-nested", owner: "later", ending: "nested" },
];

export const hasActionOwner = (scenario: ActionScenario) =>
  scenario.ending !== "disposed" &&
  scenario.ending !== "settled" &&
  scenario.ending !== "independent";
