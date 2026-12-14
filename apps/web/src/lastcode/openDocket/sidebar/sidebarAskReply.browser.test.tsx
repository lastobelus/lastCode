import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { EnvironmentId, LastCodeOpenDocketAskId, ThreadId } from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../../test/render";
import { toastManager } from "../../../components/ui/toast";
import { m } from "../../../i18n/messages";
import { makeThreadFixture } from "../../../test-fixtures";
import { performSidebarReply, verifySidebarAskReply } from "./sidebarAskReply";

const timestamp = "2026-01-01T00:00:00.000Z";
const thread = scopeThreadRef(EnvironmentId.make("example"), ThreadId.make("launch"));
const ask = {
  id: LastCodeOpenDocketAskId.make("approve-launch"),
  title: "Approve launch?",
  state: "ready",
  source: "agent",
  version: 1,
  blocking: false,
  createdAt: timestamp,
  updatedAt: timestamp,
  notificationFailed: false,
} as const;
const listing = {
  supportsAskReplies: true,
  asks: [ask],
  closedCount: 0,
  revision: 1,
  historyRevision: "1:0",
  hasUndeliveredNotice: false,
};

it.each(["verification", "send"] as const)(
  "reports a %s failure with the thread title after its card unmounts",
  async (phase) => {
    const shell = makeThreadFixture({ id: thread.threadId, title: "Launch planning" });
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const send = vi.fn(async (_input: StartThreadTurnInput) => {
      waiting.resolve();
      await release.promise;
      return AsyncResult.fail(new Error("Connection closed"));
    });
    const reply = () =>
      performSidebarReply({
        threadTitle: shell.title,
        m,
        verify: async () => {
          if (phase === "verification") {
            waiting.resolve();
            await release.promise;
          }
          return verifySidebarAskReply(
            thread,
            ask,
            "Yes",
            phase === "verification" ? null : listing,
            shell,
            true,
          );
        },
        send,
        refresh: async () => true,
      });
    await using screen = await render(
      <button onClick={() => void reply().then(completed.resolve, completed.reject)}>Yes</button>,
    );
    using notice = vi.spyOn(toastManager, "add").mockReturnValue("test-reply");
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waiting.promise;
    await screen.unmount();
    await act(async () => {
      release.resolve();
      await completed.promise;
    });
    expect(send).toHaveBeenCalledTimes(phase === "verification" ? 0 : 1);
    if (phase === "send") {
      const { message } = send.mock.calls[0]![0];
      const records = message.context?.records ?? [];
      const ref = records[0]?.contextId;
      const prompt = projectComposerContextForProvider({ text: message.text, records });
      expect(prompt).toContain(`[Response: Approve launch?; ref=${ref}] Yes`);
      expect(prompt).toContain(`<t3_context version="1">\n<context kind="response" id="${ref}">`);
      expect(prompt).toContain('"askId":"approve-launch","askVersion":1');
    }
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({
        type: phase === "verification" ? "warning" : "error",
        description:
          phase === "verification" ? "Launch planning" : "Launch planning · Connection closed",
      }),
    );
  },
);
