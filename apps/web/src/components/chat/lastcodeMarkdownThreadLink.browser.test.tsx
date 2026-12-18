import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { useLegacyMarkdownThreadTarget } from "./lastcodeMarkdownThreadLink";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const { metadata, requests } = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    metadata: Atom.family((_owner: string) =>
      Atom.make(AsyncResult.success<Record<string, { title: string; projectId: null }>>({})),
    ),
    requests: vi.fn(),
  };
});

vi.mock(import("../../state/threads"), () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) } as never,
}));
vi.mock(import("../../state/presentation"), async () => ({
  environmentSummaries: {
    identitiesAtom: (await import("effect/reactivity")).Atom.make([
      { environmentId: "local" },
      { environmentId: "remote" },
    ]),
  } as never,
}));
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: {
    threadLinkMetadata: (request: { environmentId: string; input: { threadIds: string[] } }) => {
      requests(request);
      return metadata(request.environmentId);
    },
  } as never,
}));

const link = parseThreadLinkHref("t3-thread://v1/remote/feature%2Fnotes")!;
const candidates = threadLinkCandidates(link, local);

function LegacyTarget({ peerOnly }: { peerOnly: boolean }) {
  const resolution = useLegacyMarkdownThreadTarget(link, local, candidates, peerOnly);
  const target = resolution?.target;
  return (
    <output>{target ? `${target.ref.environmentId}: ${target.metadata.title}` : "Missing"}</output>
  );
}

it("keeps scoped and legacy slash IDs on their own environments and prefers a scoped match", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    metadata(local),
    AsyncResult.success({ "remote/feature/notes": { title: "Local notes", projectId: null } }),
  );
  await using screen = await render(
    <RegistryContext value={registry}>
      <LegacyTarget peerOnly={false} />
    </RegistryContext>,
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("local: Local notes");
  expect(requests.mock.calls.map(([request]) => request)).toEqual(
    expect.arrayContaining([
      { environmentId: remote, input: { threadIds: ["feature%2Fnotes", "feature/notes"] } },
      {
        environmentId: local,
        input: { threadIds: ["remote/feature%2Fnotes", "remote/feature/notes"] },
      },
    ]),
  );

  await act(() =>
    registry.set(
      metadata(remote),
      AsyncResult.success({
        "feature%2Fnotes": { title: "Literal notes", projectId: null },
        "feature/notes": { title: "Decoded notes", projectId: null },
      }),
    ),
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("remote: Literal notes");
});

it("resolves an ambiguous local ID without querying a peer over a missing direct connection", async () => {
  requests.mockClear();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    metadata(local),
    AsyncResult.success({ "remote/feature%2Fnotes": { title: "Local notes", projectId: null } }),
  );
  await using screen = await render(
    <RegistryContext value={registry}>
      <LegacyTarget peerOnly />
    </RegistryContext>,
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("local: Local notes");
  expect(requests.mock.calls.every(([request]) => request.environmentId === local)).toBe(true);
});
