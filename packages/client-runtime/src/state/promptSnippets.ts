import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PromptSnippetsListResult } from "@t3tools/contracts/promptSnippets";
import { promptSnippetTextKey } from "@t3tools/shared/promptSnippetSearch";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createPromptSnippetPickerList<E>(
  catalog: Atom.Atom<EnvironmentCatalogState>,
  list: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<PromptSnippetsListResult, E>>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const local = get(list(environmentId));
      const otherCounts = new Map<string, number>();
      const addCount = (textKey: string, count: number) => {
        otherCounts.set(textKey, (otherCounts.get(textKey) ?? 0) + count);
      };
      for (const otherId of enabledEnvironmentIds(get(catalog))) {
        if (otherId === environmentId) continue;
        const other = get(list(otherId));
        if (!AsyncResult.isSuccess(other)) continue;
        for (const { text, useCount } of other.value.snippets)
          addCount(promptSnippetTextKey(text), useCount);
        for (const { textKey, useCount } of other.value.dismissedUsage ?? [])
          addCount(textKey, useCount);
      }
      if (otherCounts.size === 0) return local;
      return AsyncResult.map(local, (state) => ({
        ...state,
        snippets: state.snippets.map((snippet) => {
          const otherCount = otherCounts.get(promptSnippetTextKey(snippet.text)) ?? 0;
          return otherCount === 0
            ? snippet
            : { ...snippet, useCount: snippet.useCount + otherCount };
        }),
      }));
    }).pipe(Atom.withLabel(`prompt-snippets:picker:${environmentId}`)),
  );
}

export function createPromptSnippetsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  catalog: Atom.Atom<EnvironmentCatalogState>,
) {
  const localList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "prompt-snippets:list",
    tag: WS_METHODS.promptSnippetsList,
    staleTimeMs: 0,
    idleTtlMs: 0,
    refreshIntervalMs: 2_000,
  });
  return {
    list: createPromptSnippetPickerList(catalog, (environmentId) =>
      localList({ environmentId, input: {} }),
    ),
    save: createEnvironmentRpcCommand(runtime, {
      label: "prompt-snippets:save",
      tag: WS_METHODS.promptSnippetsSave,
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(localList({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    recordUse: createEnvironmentRpcCommand(runtime, {
      label: "prompt-snippets:record-use",
      tag: WS_METHODS.promptSnippetsRecordUse,
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(localList({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "prompt-snippets:restore",
      tag: WS_METHODS.promptSnippetsRestore,
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(localList({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    dismiss: createEnvironmentRpcCommand(runtime, {
      label: "prompt-snippets:dismiss",
      tag: WS_METHODS.promptSnippetsDismiss,
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(localList({ environmentId: target.environmentId, input: {} })),
        ),
    }),
    discover: createEnvironmentRpcCommand(runtime, {
      label: "prompt-snippets:discover",
      tag: WS_METHODS.promptSnippetsDiscover,
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.refresh(localList({ environmentId: target.environmentId, input: {} })),
        ),
    }),
  };
}
