import * as NodeURL from "node:url";

export const CATALOG_ORDER_CHECK = {
  kind: "command",
  label: "Check upstream i18n catalog order",
  command: "vp",
  // Historical candidates can predate the guard. Use the tooling checkout's script.
  args: [
    "exec",
    "node",
    NodeURL.fileURLToPath(new URL("../lastcode-i18n-order.ts", import.meta.url)),
  ],
} as const;

export const pinnedCatalogOrderCheck = (upstreamCommit: string) => ({
  ...CATALOG_ORDER_CHECK,
  args: [...CATALOG_ORDER_CHECK.args, "--upstream", upstreamCommit],
});

export const PUBLICATION_CHECKS = [
  {
    kind: "command",
    label: "Check unused code",
    command: "vp",
    args: ["run", "knip:check"],
  },
  {
    kind: "command",
    label: "Check generated GitHub GraphQL operations",
    command: "vp",
    args: ["run", "--filter", "@t3tools/source-control-github", "generate", "--check"],
  },
  {
    kind: "command",
    label: "Check generated Expo GraphQL operations",
    command: "vp",
    args: ["run", "--filter", "t3", "generate", "--check"],
  },
  CATALOG_ORDER_CHECK,
] as const;
