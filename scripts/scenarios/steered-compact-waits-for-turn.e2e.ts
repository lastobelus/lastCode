import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const threadRuntimeSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = (yield* Path.Path).join(T3_HOME, "userdata/settings.json");
  const original = yield* fs.readFileString(settingsPath);
  const settings = yield* decodeSettings(original);
  return {
    supervise: fs.writeFileString(
      settingsPath,
      yield* encodeSettings({ ...settings, defaultRuntimeMode: "approval-required" }),
    ),
    restore: fs.writeFileString(settingsPath, original),
  };
});

test("/compact sent while the agent works waits for the turn", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  const longWork = await t3.thread({
    project,
    title: "Long work",
    messages: [],
    model: "showcase",
  });
  await t3.open(longWork);
  const composer = screen.getByRole("textbox");
  await composer.tap();
  // The trailing space closes the slash menu so Enter submits the command.
  await composer.pressSequentially("/compact ");
  await runPromise(makeState(T3_HOME).cli(["thread", "send", longWork.threadId, "Show me around"]));
  await screen.getByText("Working for", { exact: false }).waitFor();
  await composer.press("Enter");
  await expect(screen.getByRole("listitem", "Queued message 1 of 1, not sent")).toContainText(
    "/compact",
  );

  const settings = await runPromise(threadRuntimeSettings);
  try {
    // The approval holds the active turn while the queued command moves ahead of the follow-up.
    await runPromise(settings.supervise);
    const waiting = await t3.thread({
      project,
      title: "Waiting work",
      messages: ["Change the file"],
      model: "approval",
    });
    const { cli } = makeState(T3_HOME);
    await runPromise(cli(["thread", "send", waiting.threadId, "Summarize the work"]));
    // Positional sends queue without answering the pending approval.
    await runPromise(cli(["thread", "send", waiting.threadId, "/compact"]));
    await t3.open(waiting);

    const first = screen.getByRole("listitem", "Queued message 1 of 2, not sent");
    const second = screen.getByRole("listitem", "Queued message 2 of 2, not sent");
    await expect(first).toContainText("Summarize the work");
    await expect(second).toContainText("/compact");
    await second.getByRole("button", "Move command to front").tap();
    await expect(first).toContainText("/compact");
    await expect(second).toContainText("Summarize the work");
    await expect(first).toContainText("Current turn needs input");
    await app.screenshot("command-first");
  } finally {
    await runPromise(settings.restore);
  }
});
