import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type LastCodeOpenDocketOrigin,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { OpenDocketExchange } from "./OpenDocketExchange";

const thread = {
  environmentId: EnvironmentId.make("docket-environment"),
  threadId: ThreadId.make("docket-thread"),
};
const createdAt = "2026-01-01T00:00:00.000Z";
const exchange: LastCodeOpenDocketOrigin = {
  runId: RunId.make("docket-run"),
  detail: "The second draft is here\n/artifacts/draft.md:4",
  trigger: {
    id: MessageId.make("docket-trigger"),
    text: "Review the [prior draft](/artifacts/prior.md).",
    createdAt,
    sender: "owner",
    senderTitle: null,
    attachments: [],
    canJumpToMessage: true,
  },
  response: null,
  waitsOn: "Review https://example.com/review",
  unblocks: "See [the checklist](/artifacts/checklist.md).",
  missingTrigger: false,
  missingResponse: false,
  changes: [],
};

it("opens a file from the ask while keeping links in its surrounding context", async () => {
  await using screen = await render(
    <OpenDocketExchange thread={thread} origin={exchange} waiting />,
  );
  await expect.element(screen.getByRole("link", { name: /prior draft/ })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /example\.com/ })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /the checklist/ })).toBeVisible();
  await userEvent.click(screen.getByRole("link", { name: /draft\.md/ }));
  const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, thread);
  expect(panel.activeSurfaceId).toBe("file:/artifacts/draft.md");
});
