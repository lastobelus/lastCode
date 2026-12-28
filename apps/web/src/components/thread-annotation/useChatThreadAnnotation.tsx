import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadAnnotation } from "@t3tools/contracts/threadMetadata";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadAnnotationEntries, threadAnnotationId } from "@t3tools/shared/threadAnnotation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { ChevronDownIcon, EyeOffIcon, StickyNoteIcon } from "lucide-react";
import { getMessages, msg, useMessages } from "gt-react";
import { useState } from "react";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadEnvironment } from "../../state/threads";
import { useClientSettings } from "../../hooks/useSettings";
import { useUiStateStore } from "../../uiStateStore";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import {
  runThreadAnnotationBodySave,
  threadAnnotationBannerPresentation,
  ThreadAnnotationActions,
  ThreadAnnotationEditorDialog,
  useThreadAnnotationBodyPending,
} from "./ThreadAnnotation";
import {
  parseThreadAnnotationSubmission,
  saveThreadAnnotationSubmission,
} from "./threadAnnotationSubmission";

import { showThreadNow, type AnnotationEdit } from "./threadAnnotationHideUntil.logic";

const annotationFailureTitles = {
  save: msg("Failed to save annotation"),
  resolve: msg("Failed to resolve annotation"),
  reopen: msg("Failed to reopen annotation"),
  show: msg("Failed to show thread"),
};

async function reportAnnotationFailure(
  action: keyof typeof annotationFailureTitles,
  result: AtomCommandResult<unknown, unknown>,
) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(annotationFailureTitles[action]),
      description: error instanceof Error ? error.message : m(msg("An error occurred.")),
    }),
  );
}

function useAnnotationMutations(
  threadRef: ScopedThreadRef | null,
  canAnnotate: boolean,
  routeKey: string,
) {
  const upsert = useOrchestrationCommand(threadEnvironment.upsertAnnotation, {
    reportFailure: false,
  });
  const resolve = useOrchestrationCommand(threadEnvironment.resolveAnnotation, {
    reportFailure: false,
  });
  const reopen = useOrchestrationCommand(threadEnvironment.reopenAnnotation, {
    reportFailure: false,
  });
  const [resolution, setResolution] = useState<{ key: string } | null>(null);
  const bodyPending = useThreadAnnotationBodyPending(threadRef);
  const save = async (
    edit: AnnotationEdit,
    annotationId?: string,
    createNew = false,
    action: "save" | "show" = "save",
  ): Promise<boolean> => {
    if (threadRef === null || !canAnnotate) return false;
    return runThreadAnnotationBodySave(threadRef, async () => {
      const result = await upsert({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          ...edit,
          ...(annotationId !== undefined ? { annotationId } : {}),
          ...(createNew ? { createNew: true } : {}),
        },
      });
      reportAnnotationFailure(action, result);
      return result._tag === "Success";
    });
  };
  const changeResolution = async (next: "resolve" | "reopen", annotationId?: string) => {
    if (threadRef === null || !canAnnotate) return;
    const operation = { key: routeKey };
    setResolution(operation);
    const command = next === "resolve" ? resolve : reopen;
    await (async () => {
      const result = await command({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          ...(annotationId !== undefined ? { annotationId } : {}),
        },
      });
      reportAnnotationFailure(next, result);
    })().finally(() => setResolution((current) => (current === operation ? null : current)));
  };
  return { save, changeResolution, pending: bodyPending || resolution?.key === routeKey };
}

function useAnnotationBanner(input: {
  routeThreadRef: ScopedThreadRef;
  annotation: ThreadAnnotation | null;
  canAnnotate: boolean;
  cwd: string | null;
  pending: boolean;
  onEdit: () => void;
  onSave: (body: string) => Promise<boolean>;
  onResolve: () => void;
  onShowNow: (() => void) | undefined;
}) {
  const messages = useMessages();
  const {
    routeThreadRef,
    annotation,
    canAnnotate,
    cwd,
    pending,
    onEdit,
    onSave,
    onResolve,
    onShowNow,
  } = input;
  const key = scopedThreadKey(routeThreadRef);
  const expandByDefault = useClientSettings((settings) => settings.expandThreadAnnotations);
  const savedExpansion = useUiStateStore((store) => store.threadAnnotationExpansionById[key]);
  const expanded =
    savedExpansion?.updatedAt === annotation?.updatedAt
      ? (savedExpansion?.expanded ?? expandByDefault)
      : expandByDefault;
  const setExpanded = useUiStateStore((store) => store.setThreadAnnotationExpanded);
  const [dismissal, setDismissal] = useState<{ route: string; version: string | null }>({
    route: key,
    version: null,
  });
  if (dismissal.route !== key) setDismissal({ route: key, version: null });
  if (annotation?.resolvedAt !== null) return null;
  const version = `${key}:${annotation.updatedAt}`;
  if (dismissal.version === version) return null;
  const toggleExpanded = () => setExpanded(key, annotation.updatedAt, !expanded);
  const Icon = annotation.hideUntil ? EyeOffIcon : StickyNoteIcon;
  const banner: ComposerBannerStackItem = {
    id: `thread-annotation:${version}`,
    variant: "warning",
    icon: <Icon aria-hidden className="size-3.5" />,
    ...threadAnnotationBannerPresentation(
      {
        annotation,
        cwd: cwd ?? undefined,
        expanded,
        onBodyChange: canAnnotate ? onSave : undefined,
        threadRef: routeThreadRef,
      },
      messages,
    ),
    actions: canAnnotate ? (
      <ThreadAnnotationActions
        annotation={annotation}
        onEdit={onEdit}
        onReopen={() => undefined}
        onResolve={onResolve}
        onShowNow={onShowNow}
        expanded={expanded}
        onToggleExpanded={toggleExpanded}
        pending={pending}
      />
    ) : (
      <Button
        aria-expanded={expanded}
        aria-label={
          expanded ? messages(msg("Collapse annotation")) : messages(msg("Expand annotation"))
        }
        size="icon-xs"
        variant="ghost-warning"
        onClick={toggleExpanded}
      >
        <ChevronDownIcon className={expanded ? "size-3.5" : "size-3.5 -rotate-90"} />
      </Button>
    ),
    dismissLabel: messages(msg("Dismiss thread annotation")),
    onDismiss: () => setDismissal({ route: key, version }),
  };
  return banner;
}

export function useChatThreadAnnotation(input: {
  routeThreadRef: ScopedThreadRef;
  threadRef: ScopedThreadRef | null;
  annotation: ThreadAnnotation | null;
  supported: boolean;
  hasUserMessage: () => boolean;
  cwd: string | null;
}) {
  const m = useMessages();
  const { routeThreadRef, threadRef, annotation, supported, hasUserMessage, cwd } = input;
  const routeKey = scopedThreadKey(routeThreadRef);
  const canOperate = useEnvironmentScope(
    routeThreadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canAnnotate =
    canOperate && threadRef !== null && supported && (annotation !== null || hasUserMessage());
  const configs = useServerConfigs();
  const environment = configs.get(routeThreadRef.environmentId)?.environment;
  const supportsHideUntil = environment?.capabilities.threadAnnotationHideUntil === true;
  const hideUntil =
    supportsHideUntil && threadRef
      ? { threadRef, serverVersion: environment.serverVersion }
      : undefined;
  const mutations = useAnnotationMutations(threadRef, canAnnotate, routeKey);
  const [editor, setEditor] = useState<{
    route: string;
    createNew: boolean;
    annotationId: string | undefined;
  } | null>(null);
  if (editor !== null && editor.route !== routeKey) setEditor(null);
  const openEditor = () =>
    setEditor({
      route: routeKey,
      createNew: annotation?.resolvedAt !== null,
      annotationId: annotation?.resolvedAt === null ? threadAnnotationId(annotation) : undefined,
    });
  const editAnnotation = (annotationId?: string) =>
    setEditor({
      route: routeKey,
      createNew: false,
      annotationId: annotationId ?? (annotation ? threadAnnotationId(annotation) : undefined),
    });
  const currentId = annotation ? threadAnnotationId(annotation) : undefined;
  const bodyEdit = (body: string): AnnotationEdit =>
    supportsHideUntil ? { body, bodyEdited: true } : { body };
  const saveCurrent = (body: string) => mutations.save(bodyEdit(body), currentId);
  const trigger = annotation?.hideUntil;
  const onOpenChange = (open: boolean) => {
    if (open) openEditor();
    else setEditor((current) => (current === editor ? null : current));
  };
  const onResolve = (annotationId?: string) =>
    void mutations.changeResolution("resolve", annotationId ?? currentId);
  const banner = useAnnotationBanner({
    routeThreadRef,
    annotation,
    canAnnotate,
    cwd,
    pending: mutations.pending,
    onEdit: () => editAnnotation(),
    onSave: saveCurrent,
    onResolve: () => onResolve(),
    onShowNow:
      supportsHideUntil && trigger
        ? () => void mutations.save(showThreadNow(trigger), currentId, false, "show")
        : undefined,
  });

  const interceptSubmission = (submission: {
    target: ComposerThreadTarget;
    prompt: string;
    directAnnotation: boolean;
    onDraftConsumed: () => void;
  }): boolean | Promise<boolean> => {
    if (submission.directAnnotation) return false;
    const draft = useComposerDraftStore.getState().getComposerDraft(submission.target);
    const command = parseThreadAnnotationSubmission(submission.prompt, draft);
    if (command === null) return false;
    if (!canAnnotate) {
      const unavailable = threadRef !== null && !supported;
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: unavailable ? m(msg("Annotations unavailable")) : m(msg("Send a message first")),
          description: unavailable
            ? m(
                msg`This environment needs a newer ${{ product: "LastCode" }} server to annotate threads.`,
              )
            : m(msg("Annotations can be added after the thread has its first message.")),
        }),
      );
      return true;
    }
    if (command.kind === "open-editor") {
      useComposerDraftStore.getState().setPrompt(submission.target, "");
      submission.onDraftConsumed();
      openEditor();
      return true;
    }
    return saveThreadAnnotationSubmission({
      target: submission.target,
      draft,
      save: () =>
        mutations.save(
          bodyEdit(command.body),
          annotation?.resolvedAt === null ? currentId : undefined,
          annotation?.resolvedAt !== null,
        ),
      onDraftConsumed: submission.onDraftConsumed,
    }).then(() => true);
  };
  return {
    canAnnotate,
    openEditor,
    interceptSubmission,
    banner,
    editor: (
      <ThreadAnnotationEditorDialog
        key={routeKey}
        annotation={
          editor?.createNew
            ? null
            : (threadAnnotationEntries(annotation).find(
                (entry) => threadAnnotationId(entry) === editor?.annotationId,
              ) ?? null)
        }
        hideUntil={hideUntil}
        open={editor !== null && editor.route === routeKey && canAnnotate}
        onOpenChange={onOpenChange}
        onSave={(edit) => mutations.save(edit, editor?.annotationId, editor?.createNew)}
      />
    ),
    timeline: {
      annotation,
      ...(canAnnotate
        ? {
            onAnnotationBodyChange: (body: string, annotationId?: string) =>
              mutations.save(bodyEdit(body), annotationId ?? currentId),
            onAnnotationEdit: editAnnotation,
            onAnnotationResolve: onResolve,
            onAnnotationReopen: (annotationId?: string) =>
              void mutations.changeResolution("reopen", annotationId ?? currentId),
          }
        : {}),
    },
  };
}
