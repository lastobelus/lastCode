import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PromptSnippet, PromptSnippetsListResult } from "@t3tools/contracts/promptSnippets";
import { promptSnippetTextKey } from "@t3tools/shared/promptSnippetSearch";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { createPromptSnippetPickerList } from "./promptSnippets.ts";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");

function entry(environmentId: EnvironmentId, enabled = true) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label: environmentId,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    profile: Option.none(),
    enabled,
  };
}

function snippet(
  id: string,
  useCount: number,
  text = "Anything left for this thread?",
): PromptSnippet {
  return {
    id,
    title: id,
    text,
    useCount,
    queryUses: [{ query: id, count: useCount }],
    lastUsedAt: null,
  };
}

function library(...snippets: PromptSnippet[]): PromptSnippetsListResult {
  return { snippets, lastDiscoveryAt: null, discovering: false, lastError: null };
}

it("totals matching prompt uses in either environment while keeping each library local", () => {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [first, entry(first)],
      [second, entry(second)],
    ]),
  });
  const firstPrompt = snippet("first-id", 8);
  const secondPrompt = snippet("second-id", 1);
  const otherPrompt = snippet("first-id", 12, "Review this change.");
  const firstList = Atom.make(AsyncResult.success(library(firstPrompt)));
  const secondList = Atom.make<AsyncResult.AsyncResult<PromptSnippetsListResult, string>>(
    AsyncResult.success(library(secondPrompt, otherPrompt)),
  );
  const pickerList = createPromptSnippetPickerList(catalog, (id) =>
    id === first ? firstList : secondList,
  );
  const registry = AtomRegistry.make();
  const prompts = (id: EnvironmentId) =>
    AsyncResult.getOrThrow(registry.get(pickerList(id))).snippets;

  try {
    expect(prompts(first)).toEqual([{ ...firstPrompt, useCount: 9 }]);
    expect(prompts(second)).toEqual([{ ...secondPrompt, useCount: 9 }, otherPrompt]);

    registry.set(
      secondList,
      AsyncResult.success(library({ ...secondPrompt, useCount: 2 }, otherPrompt)),
    );
    expect(prompts(first)).toEqual([{ ...firstPrompt, useCount: 10 }]);

    registry.set(
      secondList,
      AsyncResult.success({
        ...library(otherPrompt),
        dismissedUsage: [{ textKey: promptSnippetTextKey(secondPrompt.text), useCount: 2 }],
      }),
    );
    expect(prompts(first)).toEqual([{ ...firstPrompt, useCount: 10 }]);
    expect(prompts(second)).toEqual([otherPrompt]);
    registry.set(
      secondList,
      AsyncResult.success(library({ ...secondPrompt, useCount: 2 }, otherPrompt)),
    );
    expect(prompts(first)).toEqual([{ ...firstPrompt, useCount: 10 }]);

    registry.set(secondList, AsyncResult.fail("unavailable"));
    expect(prompts(first)).toEqual([firstPrompt]);
    expect(registry.get(pickerList(second))).toEqual(registry.get(secondList));

    registry.set(secondList, AsyncResult.success(library(secondPrompt, otherPrompt)));
    registry.set(catalog, {
      isReady: true,
      entries: new Map([
        [first, entry(first)],
        [second, entry(second, false)],
      ]),
    });
    expect(prompts(first)).toEqual([firstPrompt]);
  } finally {
    registry.dispose();
  }
});
