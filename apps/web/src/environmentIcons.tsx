import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentMachineKind,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import type { EnvironmentIconColor } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";
import type { ComponentProps, CSSProperties } from "react";

import type { MessageResolver } from "./i18n/messages";
import { cn } from "./lib/utils";
import { EnvironmentMachineIcon } from "./components/EnvironmentMachineIcon";
import { useEnvironment } from "./state/environments";
import { useClientSettings } from "./hooks/useSettings";

export type EnvironmentIconKind = EnvironmentMachineKind;
export type EnvironmentIconContext = "hover" | "legacy-row" | "project" | "settings" | "v2-row";

const DEFAULT_CONTEXT_CLASS: Record<EnvironmentIconContext, string> = {
  hover: "text-muted-foreground",
  "legacy-row": "text-muted-foreground/40",
  project: "text-icon-muted",
  settings: "text-muted-foreground",
  "v2-row": "text-sidebar-muted-foreground/70",
};

export function normalizeEnvironmentIconColor(value: string): EnvironmentIconColor | undefined {
  const normalized = value.trim().toLowerCase();
  return /^#[\da-f]{6}$/.test(normalized) ? (normalized as EnvironmentIconColor) : undefined;
}

export function updateEnvironmentIconColors(
  colors: Readonly<Record<string, EnvironmentIconColor>>,
  environmentId: EnvironmentId,
  value: string,
): Record<string, EnvironmentIconColor> {
  const next = { ...colors };
  const normalized = normalizeEnvironmentIconColor(value);
  if (normalized === undefined) {
    delete next[environmentId];
  } else {
    next[environmentId] = normalized;
  }
  return next;
}

export function formatLocalEnvironmentLabel(label: string | null | undefined): string {
  const normalized = label?.trim();
  return `${normalized && normalized.length > 0 ? normalized : "Local"} (local)`;
}

export function resolveEnvironmentIconColor(
  color: EnvironmentIconColor | undefined,
  isKnownEnvironment: boolean,
): EnvironmentIconColor | undefined {
  return isKnownEnvironment ? color : undefined;
}

export function legacyThreadEnvironmentPresentation(
  input: {
    readonly isPrimary: boolean;
    readonly isDesktopLocal: boolean;
    readonly showLocalEnvironmentIcon: boolean;
    readonly environmentLabel: string | null | undefined;
  },
  resolve: MessageResolver = mSource,
) {
  return {
    showRowIcon: input.isPrimary ? input.showLocalEnvironmentIcon : !input.isDesktopLocal,
    hoverLabel: input.isPrimary
      ? input.showLocalEnvironmentIcon
        ? formatLocalEnvironmentLabel(input.environmentLabel)
        : null
      : (input.environmentLabel ??
        (input.isDesktopLocal
          ? resolve(msg({ context: "environment location" })`Local`)
          : resolve(msg({ context: "environment location" })`Remote`))),
  };
}

export function showV2ThreadCardEnvironmentIcon(
  isPrimary: boolean,
  showLocalEnvironmentIcon: boolean,
): boolean {
  return !isPrimary || showLocalEnvironmentIcon;
}

export interface ProjectEnvironmentIconEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function projectEnvironmentIconEntries(
  input: {
    readonly members: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string | null;
    }>;
    readonly primaryEnvironmentId: EnvironmentId | null;
    readonly desktopLocalEnvironmentIds: ReadonlySet<EnvironmentId>;
    readonly showLocalEnvironmentIcon: boolean;
  },
  labels: { readonly localSandbox: string; readonly remote: string } = {
    localSandbox: mSource(msg("Local sandbox")),
    remote: mSource(msg({ context: "environment location" })`Remote`),
  },
): ProjectEnvironmentIconEntry[] {
  const uniqueMembers = input.members.filter(
    (member, index, members) =>
      members.findIndex((candidate) => candidate.environmentId === member.environmentId) === index,
  );
  const orderedMembers = [
    ...uniqueMembers.filter((member) => member.environmentId === input.primaryEnvironmentId),
    ...uniqueMembers.filter((member) => member.environmentId !== input.primaryEnvironmentId),
  ];
  const isMixed = uniqueMembers.length > 1;

  return orderedMembers.flatMap((member): ProjectEnvironmentIconEntry[] => {
    if (member.environmentId === input.primaryEnvironmentId) {
      if (!input.showLocalEnvironmentIcon && !isMixed) return [];
      return [
        {
          environmentId: member.environmentId,
          label: formatLocalEnvironmentLabel(member.environmentLabel),
        },
      ];
    }
    if (input.desktopLocalEnvironmentIds.has(member.environmentId)) {
      return [
        {
          environmentId: member.environmentId,
          label: member.environmentLabel ?? labels.localSandbox,
        },
      ];
    }
    return [
      {
        environmentId: member.environmentId,
        label: member.environmentLabel ?? labels.remote,
      },
    ];
  });
}

export function EnvironmentIcon(props: {
  readonly kind: EnvironmentIconKind;
  readonly context: EnvironmentIconContext;
  readonly color?: EnvironmentIconColor | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly "aria-hidden"?: boolean | undefined;
}) {
  return (
    <EnvironmentMachineIcon
      kind={props.kind}
      aria-hidden={props["aria-hidden"]}
      className={cn(
        props.color === undefined ? DEFAULT_CONTEXT_CLASS[props.context] : undefined,
        props.className,
      )}
      style={{ ...props.style, ...(props.color === undefined ? {} : { color: props.color }) }}
    />
  );
}

/** Uses the Connections icon setting; color remains a client preference. */
export function ConnectedEnvironmentIcon({
  environmentId,
  fallbackDescriptor,
  ...props
}: Omit<ComponentProps<typeof EnvironmentIcon>, "kind"> & {
  readonly environmentId: EnvironmentId;
  readonly fallbackDescriptor?: ExecutionEnvironmentDescriptor | undefined;
}) {
  const environment = useEnvironment(environmentId);
  const savedColor = useClientSettings((settings) => settings.environmentIconColors[environmentId]);
  return (
    <EnvironmentIcon
      {...props}
      color={props.color ?? resolveEnvironmentIconColor(savedColor, environment !== null)}
      kind={resolveEnvironmentMachineKind(
        environment?.serverConfig ??
          (fallbackDescriptor === undefined ? null : { environment: fallbackDescriptor }),
      )}
    />
  );
}
