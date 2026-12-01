import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  type SessionGrantInput,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const { useEnvironmentQuery } = vi.hoisted(() => ({
  useEnvironmentQuery: vi.fn<() => { data: SessionGrantInput | null; error: string | null }>(),
}));

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mFallback };
});
vi.mock("./query", () => ({ useEnvironmentQuery }));
vi.mock("./session", () => ({ environmentSession: { sessionStateAtom: () => ({}) } }));
vi.mock("./presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: false, presentation: null }),
}));

import { useHostFileAccess } from "./lastcodeHostFileAccess";

const environmentId = EnvironmentId.make("file-access-environment");

it.each([
  { permissions: [AuthOrchestrationReadScope], canReadFiles: false, canReadLinkedFiles: true },
  { permissions: [AuthFilesystemReadScope], canReadFiles: true, canReadLinkedFiles: false },
  { permissions: [], canReadFiles: false, canReadLinkedFiles: false },
] as const)("keeps linked and workspace access separate for $permissions", (row) => {
  useEnvironmentQuery.mockReturnValue({
    data: { authenticated: true, permissions: row.permissions },
    error: null,
  });

  expect(useHostFileAccess(environmentId)).toEqual({
    canReadFiles: row.canReadFiles,
    canReadLinkedFiles: row.canReadLinkedFiles,
    isPending: false,
    error: null,
  });
});

it("cannot use earlier grants after a session error", () => {
  useEnvironmentQuery.mockReturnValue({
    data: {
      authenticated: true,
      permissions: [AuthFilesystemReadScope, AuthOrchestrationReadScope],
    },
    error: "Session expired.",
  });

  expect(useHostFileAccess(environmentId)).toEqual({
    canReadFiles: false,
    canReadLinkedFiles: false,
    isPending: false,
    error: "Session expired.",
  });
});
