import { EnvironmentId, ThreadId, type LastCodeOpenDocketRequestLink } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { OpenDocketLinkedRequest } from "./OpenDocketLinkedRequest";

const source = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("owner") };
const peer = EnvironmentId.make("peer");

it.each([null, peer])(
  "renders only valid thread destinations for environment %s",
  async (environmentId) => {
    const link = {
      environmentId,
      environmentLabel: null,
      threadId: ThreadId.make("worker/task"),
      threadTitle: "Approval worker",
      requests: null,
    } satisfies LastCodeOpenDocketRequestLink;
    const root = createRootRoute({
      component: () => (
        <>
          <OpenDocketLinkedRequest source={source} link={link} reason={undefined} />
          <OpenDocketLinkedRequest
            source={source}
            link={{ ...link, threadId: ThreadId.make("."), threadTitle: "Unresolved worker" }}
            reason={undefined}
          />
        </>
      ),
    });
    const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
    const direct = createRoute({ getParentRoute: () => chat, path: "$environmentId/$threadId" });
    const linked = createRoute({
      getParentRoute: () => chat,
      path: "linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
    });
    const router = createRouter({
      routeTree: root.addChildren([chat.addChildren([direct, linked])]),
      history: createMemoryHistory({ initialEntries: ["/home/owner"] }),
      disableGlobalCatchBoundary: true,
    });
    await router.load();
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect
      .element(screen.getByRole("link", { name: "Approval worker" }))
      .toHaveAttribute(
        "href",
        environmentId === null ? "/home/worker%2Ftask" : "/linked/home/peer/worker%2Ftask",
      );
    await expect.element(screen.getByText("Unresolved worker")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Unresolved worker" }))
      .not.toBeInTheDocument();
  },
);
