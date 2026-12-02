import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type ClientKind,
  type EnvironmentId,
  type OwnerActivityConfigureInput,
  type OwnerActivitySnapshot,
  type OwnerRestartArmInput,
  type OwnerRestartSummary,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useClientSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { useProjects, useThreadShell } from "../../state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "../ui/combobox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

const readActivity = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "owner-activity:read",
  tag: WS_METHODS.serverGetOwnerActivity,
});
const listRestarts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "owner-restarts:list",
  tag: WS_METHODS.serverListOwnerRestarts,
});
const activityQuery = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: readActivity.label,
  execute: (environmentId: EnvironmentId) =>
    Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
      readActivity.run(registry, { environmentId, input: {} }),
    ).pipe(
      Effect.map(({ enabled, generation, lastActivityMs, coverageUnknown, instances }) => ({
        enabled,
        generation,
        lastActivityMs,
        coverageUnknown,
        instances,
      })),
    ),
  idleTtlMs: 0,
  refreshIntervalMs: 25_000,
});
const restartsQuery = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: listRestarts.label,
  execute: (environmentId: EnvironmentId) =>
    Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
      listRestarts.run(registry, { environmentId, input: {} }),
    ),
  idleTtlMs: 0,
  refreshIntervalMs: 25_000,
});
const configureActivity = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "owner-activity:configure",
  tag: WS_METHODS.serverConfigureOwnerActivity,
});
const armRestart = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "owner-restarts:arm",
  tag: WS_METHODS.serverArmOwnerRestart,
});
const updateRestart = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "owner-restarts:update",
  tag: WS_METHODS.serverUpdateOwnerRestart,
});
const commandOptions = { reportFailure: false, reportDefect: false };

const clientKindLabels = {
  web: msg("Browser"),
  "desktop-renderer": msg("Desktop app"),
  mobile: msg("Mobile app"),
  unknown: msg("Other app"),
} satisfies Record<ClientKind, ReturnType<typeof msg>>;

export function LastCodeOwnerActivitySettings() {
  const gt = useGT();
  const { scope, environments, environment } = useSettingsScope();
  const singleEnvironment =
    scope.kind === "environment" || (scope.kind === "all" && environments.length === 1);
  const target = singleEnvironment ? environment : null;
  const environmentId = target?.environmentId ?? null;
  const allowed = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthAccessWriteScope);

  return (
    <SettingsSection title={gt("Activity and restarts")}>
      {target && allowed ? (
        <OwnerActivityControls
          key={target.environmentId}
          environmentId={target.environmentId}
          environmentLabel={target.label}
        />
      ) : (
        <SettingsRow
          title={gt("Activity")}
          description={
            target
              ? denied
                ? gt("Changing these settings requires permission to manage access.")
                : gt("Checking access to {environment}…", { environment: target.label })
              : singleEnvironment
                ? gt("Connect to this environment to change these settings.")
                : gt("Choose one environment in the Settings scope to change these settings.")
          }
        />
      )}
    </SettingsSection>
  );
}

function OwnerActivityControls({
  environmentId,
  environmentLabel,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const activity = useEnvironmentQuery(activityQuery({ environmentId, input: environmentId }), m);
  const canListRestarts = useAtomValue(listRestarts.permissionAtom(environmentId));
  const restarts = useEnvironmentQuery(
    canListRestarts ? restartsQuery({ environmentId, input: environmentId }) : null,
    m,
  );
  const configure = useAtomCommand(configureActivity, commandOptions);
  const arm = useAtomCommand(armRestart, commandOptions);
  const update = useAtomCommand(updateRestart, commandOptions);
  const canConfigure = useAtomValue(configureActivity.permissionAtom(environmentId));
  const canArm = useAtomValue(armRestart.permissionAtom(environmentId));
  const canApprove = useAtomValue(
    updateRestart.permissionAtom(environmentId, { action: "approve" }),
  );
  const canCancel = useAtomValue(updateRestart.permissionAtom(environmentId, { action: "cancel" }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvalId, setApprovalId] = useState<OwnerRestartSummary["id"] | null>(null);
  const snapshot = activity.data;
  const pending = restarts.data?.filter(({ state }) => state === "waiting" || state === "approved");
  const approvalRequest = pending?.find(
    ({ id, state }) => id === approvalId && state === "waiting",
  );
  const approvalAllowed = canApprove && snapshot?.enabled === true && restarts.error === null;
  const recentResults = restarts.data
    ?.filter(({ state }) => state === "launched" || state === "cancelled" || state === "failed")
    .slice(0, 5);
  const reportingIds = new Set(
    snapshot?.instances.filter(({ covered }) => covered).map(({ instanceId }) => instanceId),
  );

  const refresh = () => {
    activity.refresh();
    restarts.refresh();
  };

  async function runCommand(run: () => Promise<AtomCommandResult<unknown, unknown>>) {
    setBusy(true);
    setError(null);
    const result = await run();
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
    refresh();
    setBusy(false);
    return result._tag === "Success";
  }

  async function changeCollection(action: OwnerActivityConfigureInput["action"]) {
    if (busy || !canConfigure) return;
    if (action === "clear") {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        gt("Delete your activity history on {environment}? This also cancels pending restarts.", {
          environment: environmentLabel,
        }),
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    await runCommand(() => configure({ environmentId, input: { action } }));
  }

  async function submitRestart(input: OwnerRestartArmInput) {
    if (busy || !canArm) return false;
    return runCommand(() => arm({ environmentId, input }));
  }

  async function decideRestart(request: OwnerRestartSummary, action: "approve" | "cancel") {
    if (busy) return;
    if (action === "approve") {
      if (!approvalAllowed || request.prompt === undefined) return;
      setApprovalId(null);
    } else if (!canCancel) {
      return;
    }
    await runCommand(() => update({ environmentId, input: { id: request.id, action } }));
  }

  return (
    <>
      <SettingsRow
        title={gt("Track your activity")}
        description={gt(
          "Records when you type, click, scroll, or tap in LastCode apps connected to {environment}. An open app with no input doesn’t count. History stays on {environment} and is never sent to analytics. While this is on, local agents with full access can see the last recorded activity and whether reports are available. Turning it off cancels pending restarts.",
          { environment: environmentLabel },
        )}
        status={
          activity.error ??
          (snapshot === null
            ? gt("Loading activity…")
            : snapshot.lastActivityMs === null
              ? gt("No activity recorded yet.")
              : gt("Last activity at {time}", {
                  time: formatDateTimeTimestamp(
                    new Date(snapshot.lastActivityMs).toISOString(),
                    timestampFormat,
                  ),
                }))
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || snapshot === null || !canConfigure || activity.error !== null}
              onClick={() => void changeCollection("clear")}
            >
              <T>Clear activity history</T>
            </Button>
            <Switch
              aria-label={gt("Track your activity")}
              checked={snapshot?.enabled ?? false}
              disabled={busy || snapshot === null || !canConfigure || activity.error !== null}
              onCheckedChange={(enabled) => void changeCollection(enabled ? "enable" : "disable")}
            />
          </div>
        }
      />
      {snapshot?.enabled && (
        <RestartForm
          key={snapshot.generation}
          environmentId={environmentId}
          snapshot={snapshot}
          disabled={busy || !canArm || activity.error !== null || restarts.error !== null}
          onSubmit={submitRestart}
        />
      )}
      <SettingsRow
        title={gt("Pending restarts")}
        status={
          canListRestarts
            ? (restarts.error ?? (pending === undefined ? gt("Loading restarts…") : undefined))
            : gt("Access denied")
        }
        control={
          <Button size="sm" variant="outline" disabled={busy || !canListRestarts} onClick={refresh}>
            <T>Refresh</T>
          </Button>
        }
      >
        {pending?.length === 0 && (
          <p className="mt-2 pb-2 text-sm text-muted-foreground">
            <T>No pending restarts.</T>
          </p>
        )}
        {pending && pending.length > 0 && (
          <ul className="mt-2 space-y-2 pb-2">
            {pending.map((request) => (
              <li key={request.id} className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="wrap-anywhere text-sm font-medium">{request.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {request.state === "approved"
                      ? gt("Approved")
                      : snapshot?.coverageUnknown ||
                          request.requiredInstances.some(
                            (instanceId) => !reportingIds.has(instanceId),
                          )
                        ? gt("Waiting for a required app to report")
                        : gt("Waiting for 30 minutes of inactivity")}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {request.state === "waiting" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !approvalAllowed || request.prompt === undefined}
                      onClick={() => setApprovalId(request.id)}
                    >
                      <T>Approve now</T>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !canCancel}
                    onClick={() => void decideRestart(request, "cancel")}
                  >
                    <T>Cancel restart</T>
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </SettingsRow>
      {recentResults && recentResults.length > 0 && (
        <SettingsRow title={gt("Recent restart results")}>
          <ul className="mt-2 space-y-1 pb-2 text-sm">
            {recentResults.map((restart) => (
              <li key={restart.id} className="flex flex-wrap gap-x-2">
                {restart.state === "launched" ? (
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(
                      scopeThreadRef(environmentId, restart.targetThreadId),
                    )}
                    className="wrap-anywhere underline underline-offset-2"
                  >
                    {restart.title}
                  </Link>
                ) : (
                  <span className="wrap-anywhere">{restart.title}</span>
                )}
                <span className="text-muted-foreground">
                  {restart.state === "launched"
                    ? gt("Started")
                    : restart.state === "cancelled"
                      ? gt("Canceled")
                      : gt("Failed")}
                </span>
              </li>
            ))}
          </ul>
        </SettingsRow>
      )}
      <AlertDialog
        open={approvalRequest?.prompt !== undefined}
        onOpenChange={(open) => {
          if (!open) setApprovalId(null);
        }}
      >
        {approvalRequest?.prompt !== undefined && (
          <RestartApprovalDialog
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            sourceThreadId={approvalRequest.sourceThreadId}
            title={approvalRequest.title}
            prompt={approvalRequest.prompt}
            disabled={busy || !approvalAllowed}
            onApprove={() => void decideRestart(approvalRequest, "approve")}
          />
        )}
      </AlertDialog>
    </>
  );
}

function RestartApprovalDialog({
  environmentId,
  environmentLabel,
  sourceThreadId,
  title,
  prompt,
  disabled,
  onApprove,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  sourceThreadId: ThreadId;
  title: string;
  prompt: string;
  disabled: boolean;
  onApprove: () => void;
}) {
  const gt = useGT();
  const promptLabelId = useId();
  const source = useThreadShell(scopeThreadRef(environmentId, sourceThreadId));

  return (
    <AlertDialogPopup>
      <AlertDialogHeader className="overflow-y-auto">
        <AlertDialogTitle>
          <T>Approve now</T>
        </AlertDialogTitle>
        <AlertDialogDescription>
          {gt(
            "Approve “{title}” on {environment} now? It won’t wait for you to be inactive or for every required app to report.",
            { title, environment: environmentLabel },
          )}
        </AlertDialogDescription>
        <dl className="space-y-2 text-left text-sm">
          <div>
            <dt className="font-medium">
              <T>Source thread</T>
            </dt>
            <dd className="wrap-anywhere select-text">
              {source?.title && <div>{source.title}</div>}
              <div className="font-mono text-xs text-muted-foreground">{sourceThreadId}</div>
            </dd>
          </div>
          <div>
            <dt id={promptLabelId} className="font-medium">
              <T>Prompt for the new thread</T>
            </dt>
            <dd>
              <pre
                role="region"
                aria-labelledby={promptLabelId}
                tabIndex={0}
                className="mt-1 max-h-[min(12rem,30dvh)] overflow-auto overscroll-contain rounded-md border bg-muted/40 p-2 text-xs whitespace-pre-wrap wrap-anywhere select-text"
              >
                {prompt}
              </pre>
            </dd>
          </div>
        </dl>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button disabled={disabled} onClick={onApprove}>
          <T>Approve now</T>
        </Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}

function RestartForm({
  environmentId,
  snapshot,
  disabled,
  onSubmit,
}: {
  environmentId: EnvironmentId;
  snapshot: Pick<OwnerActivitySnapshot, "coverageUnknown" | "instances">;
  disabled: boolean;
  onSubmit: (input: OwnerRestartArmInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const formId = useId();
  const threads = useAtomValue(environmentThreadShells.environmentThreadsAtom(environmentId));
  const projects = useProjects();
  const [sourceId, setSourceId] = useState<ThreadId | null>(null);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [requiredInstances, setRequiredInstances] = useState<readonly string[]>([]);
  const projectsById = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  const options = threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.archivePending?.status !== "stopping" &&
        !thread.groupThread &&
        !thread.lineage.sideChat,
    )
    .map((thread) => ({
      id: thread.id,
      label: [
        thread.title || gt("Untitled thread"),
        projectsById.get(thread.projectId),
        thread.branch,
      ]
        .filter(Boolean)
        .join(" · "),
    }));
  const source = options.find(({ id }) => id === sourceId) ?? null;
  const sources = snapshot.instances;
  const absent = requiredInstances.filter(
    (id) => !sources.some(({ instanceId }) => instanceId === id),
  );
  const valid =
    source !== null &&
    title.trim().length > 0 &&
    prompt.trim().length > 0 &&
    requiredInstances.length > 0 &&
    absent.length === 0;

  function setRequired(id: string, checked: boolean) {
    setRequiredInstances((previous) =>
      checked ? [...previous, id] : previous.filter((value) => value !== id),
    );
  }

  return (
    <SettingsRow
      title={gt("Restart after inactivity")}
      description={gt(
        "Starts a new thread in the source thread’s workspace with your prompt once you’ve been inactive for 30 minutes, and no sooner than 30 minutes after you schedule it. Every required app must stay connected and reporting throughout. If one disconnects, the 30 minutes start over when it reconnects, or you can approve or cancel the restart yourself.",
      )}
    >
      <form
        className="mt-3 space-y-3 pb-2"
        onSubmit={async (event) => {
          event.preventDefault();
          if (disabled || !valid || source === null) return;
          const success = await onSubmit({
            sourceThreadId: source.id,
            title: title.trim(),
            prompt: prompt.trim(),
            requiredInstances,
          });
          if (success) {
            setSourceId(null);
            setTitle("");
            setPrompt("");
            setRequiredInstances([]);
          }
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor={`${formId}-source`}>
            <T>Source thread</T>
          </Label>
          <Combobox
            items={options}
            itemToStringLabel={(option) => option.label}
            isItemEqualToValue={(a, b) => a.id === b.id}
            value={source}
            disabled={disabled}
            onValueChange={(option) => setSourceId(option?.id ?? null)}
          >
            <ComboboxInput
              id={`${formId}-source`}
              size="sm"
              placeholder={gt("Choose a source thread")}
            />
            <ComboboxPopup>
              <ComboboxEmpty>
                <T>No threads found.</T>
              </ComboboxEmpty>
              <ComboboxList>
                {(option: (typeof options)[number]) => (
                  <ComboboxItem key={option.id} value={option}>
                    <span className="truncate">{option.label}</span>
                  </ComboboxItem>
                )}
              </ComboboxList>
            </ComboboxPopup>
          </Combobox>
        </div>
        <fieldset className="space-y-1.5" disabled={disabled}>
          <legend className="text-sm font-medium">
            <T>Required apps</T>
          </legend>
          {snapshot.coverageUnknown && (
            <p className="text-sm text-muted-foreground">
              <T>
                An open app can’t fully report your activity, so automatic restarts are waiting.
                Some mobile app screens can’t report input.
              </T>
            </p>
          )}
          {sources.length === 0 && absent.length === 0 && (
            <p className="text-sm text-muted-foreground">
              <T>No apps have reported activity yet.</T>
            </p>
          )}
          {(sources.length > 0 || absent.length > 0) && (
            <ul className="max-h-36 space-y-1.5 overflow-y-auto py-1">
              {sources.map(({ instanceId, clientKind, covered, coverageSinceMs }, index) => {
                const checked = requiredInstances.includes(instanceId);
                const checkboxId = `${formId}-client-${index}`;
                return (
                  <li key={instanceId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Checkbox
                      id={checkboxId}
                      aria-describedby={`${checkboxId}-coverage`}
                      checked={checked}
                      disabled={disabled || (!checked && requiredInstances.length >= 32)}
                      onCheckedChange={(next) => setRequired(instanceId, next)}
                    />
                    <Label htmlFor={checkboxId} title={instanceId}>
                      {m(clientKindLabels[clientKind])} · {instanceId.slice(-8)}
                    </Label>
                    <span id={`${checkboxId}-coverage`} className="text-xs text-muted-foreground">
                      {covered && coverageSinceMs !== null
                        ? gt("Reporting since {time}", {
                            time: formatDateTimeTimestamp(
                              new Date(coverageSinceMs).toISOString(),
                              timestampFormat,
                            ),
                          })
                        : gt("Not reporting")}
                    </span>
                  </li>
                );
              })}
              {absent.map((instanceId, index) => {
                const checkboxId = `${formId}-unavailable-client-${index}`;
                return (
                  <li key={instanceId} className="flex items-center gap-2">
                    <Checkbox
                      id={checkboxId}
                      checked
                      disabled={disabled}
                      onCheckedChange={() => setRequired(instanceId, false)}
                    />
                    <Label htmlFor={checkboxId} title={instanceId}>
                      {gt("App {id} stopped reporting. If it reloaded, select its new entry.", {
                        id: instanceId.slice(-8),
                      })}
                    </Label>
                  </li>
                );
              })}
            </ul>
          )}
        </fieldset>
        <div className="grid gap-1.5">
          <Label htmlFor={`${formId}-title`}>
            <T>New thread title</T>
          </Label>
          <Input
            id={`${formId}-title`}
            size="sm"
            maxLength={200}
            value={title}
            disabled={disabled}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${formId}-prompt`}>
            <T>Prompt for the new thread</T>
          </Label>
          <Textarea
            id={`${formId}-prompt`}
            size="sm"
            rows={2}
            maxLength={32_000}
            value={prompt}
            disabled={disabled}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </div>
        <Button type="submit" size="sm" disabled={disabled || !valid}>
          <T>Schedule restart</T>
        </Button>
      </form>
    </SettingsRow>
  );
}
