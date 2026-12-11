import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const JsonRecord = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(JsonRecord);
const encodeSettings = Schema.encodeEffect(JsonRecord);

const supervise = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* Path.Path).join(T3_HOME, "userdata/settings.json");
  const original = yield* fs.readFileString(path);
  const settings = yield* decodeSettings(original);
  const updated = yield* encodeSettings({
    ...settings,
    defaultRuntimeMode: "approval-required",
  });
  yield* fs.writeFileString(path, updated);
  return fs.writeFileString(path, original);
});

test(
  "A queued message displays its age and the current turn's pending input",
  WEB,
  async ({ t3, app, screen }) => {
    const restore = await runPromise(supervise);
    try {
      const project = await t3.project("demo");
      await runPromise(
        Effect.gen(function* () {
          const rpc = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* rpc.subscribeServerConfig({}).pipe(
            Stream.filter((event) =>
              (event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : []
              ).some(
                (provider) =>
                  provider.instanceId === "devReplay" &&
                  provider.models?.some((model) => model.slug === "approval"),
              ),
            ),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const thread = await t3.thread({
        project,
        title: "Review changes",
        messages: ["Change the file"],
        model: "approval",
      });
      const { cli } = makeState(T3_HOME);
      await runPromise(cli(["thread", "send", thread.threadId, "Summarize the review"]));
      await t3.open(thread);

      const queued = screen.getByRole("listitem", "Queued message 1 of 1, not sent");
      await queued.waitFor();
      await app.screenshot("queued-message");
      await expect(queued).toContainText("Current turn needs input");
      await queued.getByText(/^Queued for /).waitFor();
    } finally {
      await runPromise(restore);
    }
  },
);
