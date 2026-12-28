import { describe, expect, it } from "vite-plus/test";
import { mSource, type Msg } from "gt-react";
import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  isSettingsSearchScopeAvailable,
  searchSettings,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
  settingsNavGroups,
  type SettingsSearchItem,
  searchableSetting,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/access",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it.each(["work details hover", "current work status", "full list info button"])(
    "finds the current work hover preference for %s",
    (query) => {
      expect(searchSettings(query)).toContainEqual(
        expect.objectContaining({ id: "hover-current-work-details", to: "/settings/lastcode" }),
      );
    },
  );

  it.each([
    ["suspend settled worktrees", "storage-suspension-policy"],
    ["LastCode restore saved workspace", "storage-saved-workspaces"],
    ["permanent deletion", "storage-worktrees"],
  ])("finds %s on the Worktrees page", (query, id) => {
    expect(searchSettings(query)).toContainEqual(
      expect.objectContaining({ id, to: "/settings/worktrees", scope: "project-defaults" }),
    );
  });

  it.each(["incoming messages", "neutral fill", "outline"])(
    "finds incoming message appearance for %s",
    (query) => {
      expect(searchSettings(query).map((item) => item.id)).toContain("incoming-message-style");
    },
  );

  it("keeps the fill color search destination available when its row is hidden", () => {
    expect(searchSettings("message color")).toContainEqual(
      expect.objectContaining({
        id: "incoming-message-fill-color",
        to: "/settings/lastcode",
        targetId: "incoming-message-style",
      }),
    );
  });

  it.each(["quick ci mode", "github only", "always local"])(
    "finds the environment Quick CI mode for %s",
    (query) => {
      expect(searchSettings(query)).toContainEqual(
        expect.objectContaining({ id: "local-ci-quick-mode", scope: "environment-defaults" }),
      );
    },
  );
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("sharing", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mSource(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const sourceControlItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "commit-style", title: "Commit style", to: "/settings/source-control" },
    ];
    for (const [section, nav] of [
      ["Versionshantering och ärenden", "Versioner och ärenden"],
      ["Page title", "Navigation: localized suffix"],
    ] as const) {
      const translate = (message: string | Msg) =>
        message === SETTINGS_NAV_LABELS["/settings/source-control"]
          ? nav
          : message === SETTINGS_SECTION_LABELS["/settings/source-control"]
            ? section
            : mSource(message);
      for (const query of [section, nav]) {
        expect(
          searchSettings(query, sourceControlItems, translate).map((item) => item.id),
          query,
        ).toEqual(["commit-style"]);
      }
    }
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/threads",
        scope: "environment-defaults",
      });
    }
  });

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("creation")).toEqual(
      expect.arrayContaining([
        "storage-worktrees-location",
        "worktree-submodules",
        "start-from-origin",
      ]),
    );
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "terminal-close-confirmation"]),
    );
    expect(ids("display")).toEqual(
      expect.arrayContaining(["usage-limits-show-used", "language", "time-format"]),
    );
    expect(ids("updates")).toEqual(
      expect.arrayContaining(["provider-update-checks", "continue-threads-after-server-update"]),
    );
    const german = (message: string | Msg) =>
      mSource(message) === "Background activity" ? "Hintergrundaktivität" : mSource(message);
    for (const query of ["Background activity", "Hintergrundaktivität"]) {
      expect(searchSettings(query, undefined, german).map((item) => item.id)).toEqual([
        "background-activity",
        "keep-awake-while-agents-work",
        "git-fetch-interval",
      ]);
    }
    expect(ids("opening threads")).toEqual(["open-threads-at-last-user-message"]);
    expect(ids("checkouts")).toContain("project-overview");
    expect(ids("browsing")).toEqual(
      expect.arrayContaining([
        "browser-profiles",
        "browser-default-profile",
        "browser-link-target",
        "browser-auto-show-floating-preview",
        "browser-search-engine",
        "browser-default-viewport",
        "browser-default-zoom",
        "browser-default-appearance",
      ]),
    );
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    expect(settingsNavGroups(false).flatMap((group) => group.paths)).toContain("/settings/connect");
    expect(searchSettings("connect account sign in", available)).toContainEqual(
      expect.objectContaining({ id: "connect-account", to: "/settings/connect" }),
    );
    expect(getSettingsSearchTargetScope("connect-account")?.scope).toBeNull();

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "publish-agent-activity",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "t3-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
      "agent-feedback",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("opens Labs search results under All environments", () => {
    const labsItems = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
      hasPrimaryEnvironment: true,
      managedTunnelActive: true,
      hasPeerLinkHost: true,
      hasFastWorktreeCheckoutEnvironment: true,
      hasAgentFeedbackEnvironment: true,
      hasTextGeneratorsEnvironment: true,
      hasSecretProvidersEnvironment: true,
    }).filter((item) => item.to === "/settings/labs");

    const blockedInAllScope = labsItems
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(getSettingsSearchTargetScope(item.id)!.scope, "all"),
      )
      .map((item) => item.id);

    expect(blockedInAllScope).toEqual(["worktree-fast-checkout"]);
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = getSettingsSearchTargetScope(id)!.scope;
      expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
      expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(true);
    }
  });

  it("finds LastCode status and worktree indicator settings", () => {
    expect(searchSettings("compact status").map((item) => item.id)).toEqual([
      "compact-status-indicators",
      "family-status-subheaders",
    ]);
    expect(searchSettings("worktree indicators").map((item) => item.id)).toEqual([
      "show-worktree-indicators",
    ]);
  });

  it("connects the LastCode worktree-indicator setting to its catalog anchor", () => {
    expect(searchableSetting("show-worktree-indicators")).toEqual({
      id: "show-worktree-indicators",
      title: "Show worktree indicators (LastCode sidebar)",
    });
  });

  it("routes LastCode sidebar scaling to LastCode settings", () => {
    expect(searchSettings("scale LastCode sidebar")[0]).toMatchObject({
      id: "scale-legacy-sidebar",
      to: "/settings/lastcode",
    });
  });

  it("finds the independent LastCode sidebar override", () => {
    expect(searchSettings("LastCode sidebar")[0]).toMatchObject({
      id: "lastcode-sidebar",
      to: "/settings/lastcode",
    });
  });

  it("routes scrollbar sizing to LastCode settings", () => {
    expect(searchSettings("scrollbar margin")[0]).toMatchObject({
      id: "larger-scrollbars",
      to: "/settings/lastcode",
    });
  });

  it.each([
    ["show thread provider badges", "show-thread-provider-badges"],
    ["provider badge size", "thread-provider-badge-size"],
    ["provider badge transparency", "thread-provider-badge-transparency"],
  ])("routes %s to the always-visible badge toggle", (query, id) => {
    const result = searchSettings(query)[0];
    expect(result).toMatchObject({
      id,
      to: "/settings/lastcode",
    });
    expect(result?.targetId ?? result?.id).toBe("show-thread-provider-badges");
  });

  it("finds badge transparency through opacity search", () => {
    expect(searchSettings("provider badge opacity")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "thread-provider-badge-transparency",
          to: "/settings/lastcode",
        }),
      ]),
    );
  });

  it("routes project icon rounding to LastCode settings", () => {
    expect(searchSettings("rounded project icons")[0]).toMatchObject({
      id: "rounded-project-icons",
      to: "/settings/lastcode",
    });
  });
});
