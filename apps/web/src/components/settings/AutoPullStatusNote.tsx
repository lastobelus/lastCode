import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectAutoPullStatus } from "@t3tools/contracts/project";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { mSource, msg, useMessages } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { projectEnvironment } from "../../state/projects";
import { formatDayAwareTimestamp } from "../../timestampFormat";

function describeAutoPullStatus(
  status: ProjectAutoPullStatus,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = mSource,
): string {
  const at = (isoDate: string) => formatDayAwareTimestamp(isoDate, timestampFormat);
  switch (status.result) {
    case "pulled":
      return resolve(msg`Pulled at ${{ time: at(status.lastAttemptAt) }}.`);
    case "up-to-date":
      return resolve(msg`Up to date as of ${{ time: at(status.lastAttemptAt) }}.`);
    case "skipped":
    case "failed": {
      const { time, reason } = {
        time: at(status.lastAttemptAt),
        reason: status.reason ?? resolve(msg("no reason given")),
      };
      const last =
        status.result === "skipped"
          ? resolve(msg`Last skipped at ${{ time }}: ${{ reason }}.`)
          : resolve(msg`Last failed at ${{ time }}: ${{ reason }}.`);
      const success =
        status.lastSuccessAt === null
          ? resolve(msg("Not confirmed current since the server started."))
          : resolve(msg`Last current at ${{ time: at(status.lastSuccessAt) }}.`);
      return `${last} ${success}`;
    }
  }
}

export function AutoPullStatusNote({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // Older servers lack this method; their error leaves the note empty.
  const { data, isSuccess } = useEnvironmentQuery(
    projectEnvironment.autoPullStatus({ environmentId, input: { projectId } }),
    resolve,
  );
  if (!isSuccess) return null;
  return data === null
    ? resolve(msg("Not checked since the server started."))
    : describeAutoPullStatus(data, timestampFormat, resolve);
}
