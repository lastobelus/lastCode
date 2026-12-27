/** LastCode identities are append-only and independent of upstream numbering. */
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";

import OwnerActivityMigration from "../background/OwnerActivityMigration.ts";
import OwnerRestartsMigration from "../background/OwnerRestartsMigration.ts";

import Migration0048 from "./Migrations/048_ProjectionThreadAnnotation.ts";
import Migration0049 from "./Migrations/049_UpdateDrain.ts";
import Migration0050 from "./Migrations/050_UpdateDrainClaim.ts";
import Migration0051 from "./Migrations/051_ProjectionTurnRequestCorrelations.ts";
import Migration0052 from "./Migrations/052_ProjectionThreadWorktreeCleanup.ts";
import Migration0053 from "./Migrations/053_ProjectionThreadLinkedPullRequest.ts";
import Migration0054 from "./Migrations/054_ProjectionThreadsUnsettledAt.ts";
import Migration0055 from "./Migrations/055_ProjectionThreadMessageSource.ts";
import Migration0056 from "./Migrations/056_ProjectionThreadsPersistent.ts";
import Migration0057 from "./Migrations/057_ProjectionThreadAttention.ts";
import ActionRunMigration from "./ActionRunMigration.ts";
import ThreadCreatorEvidenceIndexMigration from "./Migrations/057_ThreadCreatorEvidenceIndex.ts";
import OwnedThreadIndexMigration from "./Migrations/OrchestrationV2/OwnedThreadIndex.ts";
import GroupedCreatorThreadIndexMigration from "./Migrations/OrchestrationV2/GroupedCreatorThreadIndex.ts";
import ArchiveReadIndexMigration from "./Migrations/OrchestrationV2/ArchiveReadIndex.ts";
import CommandHistoryIndexMigration from "./Migrations/OrchestrationV2/CommandHistoryIndex.ts";
import ThreadReadAuthorizationIndexMigration from "./Migrations/OrchestrationV2/ThreadReadAuthorizationIndex.ts";
import InteractiveThreadParentIndexMigration from "./Migrations/OrchestrationV2/InteractiveThreadParentIndex.ts";

import PullRequestWatchIndexMigration from "./Migrations/OrchestrationV2/PullRequestWatchIndex.ts";

import RetiredNativePromotionMigration from "./Migrations/OrchestrationV2/RetiredNativePromotion.ts";

import ProjectRegistrationMigration from "./Migrations/ProjectRegistration.ts";

import { createAuthoritySchema } from "../threadReadAuthority/Schema.ts";
import ArchiveRecordedOwnerIndexesMigration from "./Migrations/OrchestrationV2/ArchiveRecordedOwnerIndexes.ts";
import LastCodeArchiveJournalMigration from "./Migrations/LastCodeArchiveJournal.ts";
import LastUserMessageTargetIndexMigration from "./Migrations/OrchestrationV2/LastUserMessageTargetIndex.ts";
import LastCodeThreadLaunchCancellationMigration from "./Migrations/LastCodeThreadLaunchCancellation.ts";
import OpenDocketMigration from "../openDocket/OpenDocketMigration.ts";
import OpenDocketRequestMigration from "../openDocket/OpenDocketRequestMigration.ts";
import OpenDocketWaitsOnMigration from "../openDocket/OpenDocketWaitsOnMigration.ts";
import RecoveryObligationIndexesMigration from "./Migrations/OrchestrationV2/RecoveryObligationIndexes.ts";
import ScheduledTaskUpdateDeferralMigration from "./Migrations/ScheduledTaskUpdateDeferral.ts";
import LastCodeActiveShellIndexMigration from "./Migrations/OrchestrationV2/LastCodeActiveShellIndex.ts";

export const lastcodeMigrationEntries = [
  [1, "ProjectionThreadAnnotation", Migration0048],
  [2, "UpdateDrain", Migration0049],
  [3, "UpdateDrainClaim", Migration0050],
  [4, "ProjectionTurnRequestCorrelations", Migration0051],
  [5, "ProjectionThreadWorktreeCleanup", Migration0052],
  [6, "ProjectionThreadLinkedPullRequest", Migration0053],
  [7, "ProjectionThreadsUnsettledAt", Migration0054],
  [8, "ProjectionThreadMessageSource", Migration0055],
  [9, "ProjectionThreadsPersistent", Migration0056],
  [10, "ProjectionThreadAttention", Migration0057],
  [11, "ActionResumeRuns", ActionRunMigration],
  [12, "ThreadCreatorEvidenceIndex", ThreadCreatorEvidenceIndexMigration],
  [13, "OrchestrationV2OwnedThreadIndex", OwnedThreadIndexMigration],
  [14, "OrchestrationV2GroupedCreatorThreadIndex", GroupedCreatorThreadIndexMigration],
  [15, "OrchestrationV2ArchiveReadIndex", ArchiveReadIndexMigration],
  [16, "OrchestrationV2CommandHistoryIndex", CommandHistoryIndexMigration],
  [17, "OrchestrationV2ThreadReadAuthorizationIndex", ThreadReadAuthorizationIndexMigration],
  [18, "OrchestrationV2InteractiveThreadParentIndex", InteractiveThreadParentIndexMigration],
  [19, "OrchestrationV2PullRequestWatchIndex", PullRequestWatchIndexMigration],
  [20, "OrchestrationV2RetiredNativePromotion", RetiredNativePromotionMigration],
  [21, "ThreadReadAuthority", createAuthoritySchema],
  [22, "ProjectRegistration", ProjectRegistrationMigration],
  [23, "OrchestrationV2ArchiveRecordedOwnerIndexes", ArchiveRecordedOwnerIndexesMigration],
  [24, "LastCodeArchiveJournal", LastCodeArchiveJournalMigration],
  [25, "OwnerActivity", OwnerActivityMigration],
  [26, "OwnerRestarts", OwnerRestartsMigration],
  [27, "OrchestrationV2LastUserMessageTargetIndex", LastUserMessageTargetIndexMigration],
  [28, "LastCodeThreadLaunchCancellation", LastCodeThreadLaunchCancellationMigration],
  [29, "OpenDocket", OpenDocketMigration],
  [30, "OpenDocketRequests", OpenDocketRequestMigration],
  [31, "OpenDocketWaitsOn", OpenDocketWaitsOnMigration],
  [32, "OrchestrationV2RecoveryObligationIndexes", RecoveryObligationIndexesMigration],
  [33, "ScheduledTaskUpdateDeferral", ScheduledTaskUpdateDeferralMigration],
  [34, "OrchestrationV2LastCodeActiveShellIndex", LastCodeActiveShellIndexMigration],
] as const;

export const lastcodeMigrationManifest = lastcodeMigrationEntries.map(
  ([id, name]) => [id, name] as const,
);
const run = Migrator.make({});
export const runLastCodeMigrations = Effect.fn("runLastCodeMigrations")(function* ({
  toMigrationInclusive,
}: { readonly toMigrationInclusive?: number } = {}) {
  return yield* run({
    table: "lastcode_sql_migrations",
    loader: Migrator.fromRecord(
      Object.fromEntries(
        lastcodeMigrationEntries
          .filter(([id]) => toMigrationInclusive === undefined || id <= toMigrationInclusive)
          .map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
});
