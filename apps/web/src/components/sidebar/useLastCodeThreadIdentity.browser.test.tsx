import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { makeThreadFixture } from "../../test-fixtures";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { projectLastCodeSidebarFamilies } from "../lastcodeSidebarFamilies.logic";
import { useLastCodeThreadIdentity } from "./useLastCodeThreadIdentity";
import { render } from "../../../test/render";
const mocks = vi.hoisted(() => ({
  primary: null as EnvironmentId | null,
  local: false,
  environmentRead: vi.fn(),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSetting: () => false,
  useClientSettings: () => ({}),
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: (id: EnvironmentId) => {
    mocks.environmentRead(id);
    return {
      label: "Member environment",
      entry: {
        target: {
          _tag: "BearerConnectionTarget",
          connectionId: mocks.local ? "local:backend" : "remote",
        },
      },
    };
  },
  usePrimaryEnvironmentId: () => mocks.primary,
}));
const thread = makeThreadFixture({
  environmentId: EnvironmentId.make("member"),
  modelSelection: { instanceId: ProviderInstanceId.make("same-provider"), model: "model" },
});
function provider(name: string): ServerProvider {
  return {
    instanceId: thread.modelSelection.instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    displayName: name,
    models: [{ slug: "model", name: `${name} model`, isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };
}
const own = deriveProviderInstanceEntries([provider("Own")])[0]!;
const foreign = deriveProviderInstanceEntries([provider("Foreign")])[0]!;
const catalog = new Map([
  [thread.environmentId, new Map([[own.instanceId, own]])],
  [EnvironmentId.make("foreign"), new Map([[foreign.instanceId, foreign]])],
]);
function Harness({ badge = false, nested = false }: { badge?: boolean; nested?: boolean }) {
  const family = projectLastCodeSidebarFamilies({
    threads: [thread],
    collapsedByKey: {},
    activeThreadKey: null,
    projectExpanded: true,
    previewCount: 5,
    listExpanded: false,
    groupingStyle: "typed-groups",
    statusForThread: () => null,
  }).renderedRows[0]!;
  const value = useLastCodeThreadIdentity(
    nested ? { ...family, parentKey: "parent" } : family,
    catalog,
    undefined,
    { enabled: badge, size: 50, transparency: 0 },
  );
  return <output>{JSON.stringify(value)}</output>;
}
function setup() {
  vi.clearAllMocks();
  mocks.primary = null;
  mocks.local = false;
}
async function renderIdentity(badge = false, nested = false) {
  const screen = await render(<Harness badge={badge} nested={nested} />, { router: false });
  const value = () =>
    JSON.parse(screen.container.textContent!) as ReturnType<typeof useLastCodeThreadIdentity>;
  return Object.assign(screen, {
    value,
    async show(badge: boolean, nested: boolean) {
      await screen.rerender(<Harness badge={badge} nested={nested} />);
      return value();
    },
  });
}
describe("row provider and environment identity", () => {
  it("uses the owning member's provider catalog despite a same-ID foreign provider", async () => {
    setup();
    await using screen = await renderIdentity();
    const value = screen.value();
    expect(mocks.environmentRead).toHaveBeenCalledExactlyOnceWith(thread.environmentId);
    expect(value.providerEntry?.displayName).toBe("Own");
    expect(value.modelLabel).toContain("Own");
    expect(value.threadEnvironmentLabel).toBe("Member environment");
    expect(value.showsThreadEnvironmentIcon).toBe(true);
  });
  it("suppresses nested environment identity unless provider badges are enabled", async () => {
    setup();
    await using screen = await renderIdentity(false, true);
    const plain = screen.value();
    expect(plain.showsThreadEnvironmentIcon).toBe(false);
    expect(plain.threadEnvironmentLabel).toBeNull();
    const badged = await screen.show(true, true);
    expect(badged.showsThreadEnvironmentIcon).toBe(true);
    expect(badged.threadEnvironmentLabel).toBe("Member environment");
  });
  it("keeps desktop-local secondary threads local without the remote glyph", async () => {
    setup();
    mocks.local = true;
    await using screen = await renderIdentity();
    const value = screen.value();
    expect(value.showsThreadEnvironmentIcon).toBe(false);
    expect(value.threadEnvironmentLabel).toBe("Member environment");
  });
  it("keeps a primary local thread icon hidden without the local-icon setting", async () => {
    setup();
    mocks.primary = thread.environmentId;
    await using screen = await renderIdentity();
    const value = screen.value();
    expect(value.showsThreadEnvironmentIcon).toBe(false);
    expect(value.threadEnvironmentLabel).toBeNull();
  });
});
