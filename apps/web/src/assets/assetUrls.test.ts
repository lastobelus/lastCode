import { mSource } from "gt-react";
import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes" | "permissions"> | null,
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => mSource,
  useMessages: () => mSource,
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <A>(callback: A) => callback,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 })
      : AsyncResult.initial(false),
}));
vi.mock("~/state/presentation", () => ({
  environmentPresentations: { connectionPhaseAtom: vi.fn() },
}));
vi.mock("~/state/session", () => ({
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("~/state/filesystem", async () => {
  const { resolveFilesystemReadAccess } = await import("@t3tools/client-runtime/state/filesystem");
  return {
    useFilesystemReadAccess: () => ({
      ...resolveFilesystemReadAccess({
        isCatalogReady: true,
        connection: { phase: state.phase, error: null },
        session: state.session,
        sessionError: null,
      }),
      canReadThreadFiles:
        state.session?.authenticated === true &&
        state.session.permissions?.includes("orchestration:read") === true,
    }),
  };
});
vi.mock("~/state/assets", () => ({
  assetEnvironment: { createUrl: state.assetQuery },
}));
vi.mock("~/state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));

import { useAssetUrlState } from "./assetUrls";

const restrictedEnvironmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const restrictedResource = { _tag: "media-file", threadId, path: "/repo/image.png" } as const;

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
});

it.each(["workspace-file", "media-file"] as const)(
  "requests only the linked file capability for restricted %s previews",
  (_tag) => {
    state.session = { authenticated: true, permissions: [AuthOrchestrationReadScope] };
    expect(
      useAssetUrlState(restrictedEnvironmentId, { ...restrictedResource, _tag }),
    ).toMatchObject({
      _tag: "Success",
    });
    expect(state.assetQuery).toHaveBeenCalledWith({
      environmentId: restrictedEnvironmentId,
      input: { resource: { ...restrictedResource, linkedThreadFile: true } },
    });
  },
);

it("keeps draft host files blocked when only published thread files are allowed", () => {
  state.session = { authenticated: true, permissions: [AuthOrchestrationReadScope] };
  expect(
    useAssetUrlState(restrictedEnvironmentId, {
      _tag: "draft-workspace-file",
      cwd: "/repo",
      path: "image.png",
    }),
  ).toEqual({ _tag: "Failure", reason: "missing-file-access" });
  expect(state.assetQuery).not.toHaveBeenCalled();
});
