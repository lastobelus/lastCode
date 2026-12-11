---
area: storage-cleanup
title: Storage cleanup
tier: yield
paths:
  - apps/server/src/storageCleanup.ts
  - apps/server/src/storageCleanupSchedule.ts
  - apps/server/src/orchestration-v2/ResourceCleanupService.ts
  - apps/server/src/orchestration-v2/WorktreeCleanupService.ts
  - apps/server/src/orchestration-v2/WorktreeCleanupPolicy.ts
  - apps/web/src/components/settings/LastCodeStorageSettings.tsx
---

# Storage cleanup

## Purpose

Checkouts, dependencies and build output that no thread is using give their disk back without the owner cleaning up by hand, and without losing unsaved work. Upstream builds the same feature; wherever its cleanup covers an intent below, we use upstream's and retire ours.

## Intents

- Cleanup never removes a checkout, task folder or dependency that a thread, preview, project or recovery still uses, and it checks each worktree's own owners rather than its project's.
- A checkout with unsaved work is suspended (see Machines and worktrees), never deleted.
- Dependencies and build output in an inactive worktree are reclaimed even while the worktree itself stays.
- Automatic cleanup runs on a schedule the owner can change or turn off.
- A failed cleanup leaves everything usable and says what blocked it.
