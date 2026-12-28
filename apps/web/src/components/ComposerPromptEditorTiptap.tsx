import "../composer-markdown-math";
import { useNativeFileDrag } from "../useNativeFileDrag";
import { allowOpenAskEscape } from "~/lastcode/openDocket/OpenDocketStrip.logic";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useAtomValue } from "@effect/atom-react";
import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";
import { documentChipKindForFileName } from "~/pierre-icons";
import {
  isProviderSkillUserInvocable,
  providerSkillHasFile,
} from "@t3tools/client-runtime/providerSkills";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import {
  Extension,
  findChildren,
  Node,
  type JSONContent,
  type TiptapEditorHTMLElement,
  type Editor as TiptapEditor,
} from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Paragraph } from "@tiptap/extension-paragraph";
import StarterKit from "@tiptap/starter-kit";
import { useGT } from "gt-react";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import {
  AllSelection,
  EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { Fragment, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { EditorContent, useEditor } from "@tiptap/react";

import { pastedPathQueryLength } from "~/composer-logic";
import { useStableCallback } from "~/hooks/useStableCallback";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import { ComposerSourceTextDirectionExtension } from "~/lastcodeComposerSourceTextDirection";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
} from "@t3tools/client-runtime/composer-editor/mentions";
import {
  buildDocJson,
  buildTiptapContent,
  flatToMarkdown,
  pmToFlat,
  serializeEditorDoc,
  serializeSelection,
  skillChipReplacements,
  type RichDocMap,
  type RichRun,
} from "~/lastcodeComposerSourceDoc";
import {
  type IsKnownModel,
  type SkillMeta,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  markAsClipboardEdit,
  markAsCompositionReplace,
} from "@t3tools/client-runtime/composer-editor/undo-grouping";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { isRichTextFormattingShortcut } from "~/keybindings";
import { cn, isMacPlatform } from "~/lib/utils";
import { hasCommandForKeyDown } from "~/shortcuts/dispatcher";
import { fileDisplayName } from "@t3tools/shared/path";
import { WorkspaceEntryTooltip } from "./chat/WorkspaceEntryIcon";
import { SavedSecretChip } from "./chat/SavedSecretChip";
import { FileTagChipContent } from "./chat/FileTagChip";
import { SkillChipPopover, skillPopoverDescription } from "./chat/SkillInlineText";
import { AssistantCitationChip } from "./chat/AssistantCitationChip";
import type { AssistantCitationSpeechTarget } from "./chat/AssistantCitationCommentEditor";
import { HiddenThreadContext } from "./chat/backgroundThread";
import {
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "@t3tools/client-runtime/composer-editor/draft-history";
import type { ComposerEditorMode } from "@t3tools/client-runtime/composer-editor/draft-history-cache";
import { ModelMentionChip, modelMentionKey, modelMentionKeysAtom } from "./chat/ModelMentionChip";
import {
  getTimelinePageScrollKey,
  isTimelineScrollKey,
  type TimelineScrollKey,
} from "./chat/pageScrollController";
import { ContextChip } from "./ContextChip";
import {
  ComposerContextActionsContext,
  ComposerContextReferenceChip,
  ComposerContextRecordsContext,
} from "./composerContextPresentation";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import {
  findAssistantCitationOccurrence,
  readStoredAssistantCitationComment,
  resolveAssistantCitationCommentDismissal,
  writeStoredAssistantCitationComment,
  type AssistantCitationOccurrence,
} from "./chat/assistantCitationCommentDismissal";
import { composerCodeBlockHighlight } from "./composerCodeBlockHighlight";
import { handleComposerEditorKeyDown } from "./composerEditorKeyDown";
import {
  importPastedComposerText,
  type PastedComposerClipboard,
  readPastedPlainText,
  readPastedComposerClipboard,
} from "./composerInlineTokenPaste";
import { planComposerListOrQuotePaste } from "~/composer-list-continuation";
import { didComposerSelectionChangeVisibly } from "@t3tools/client-runtime/composer-editor/selection";
import type { ComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import { captureComposerSourceAttachmentInsertion } from "~/lastcodeComposerAttachmentInsertion";
import {
  ComposerLivePreviewExtension,
  applyComposerSourceEdit,
  composerLivePreviewKey,
  isComposerCaretInFence,
  wrapComposerSourceSelection,
} from "~/lastcodeComposerLivePreviewTiptap";
import { normalizeComposerSourceSlice } from "~/lastcodeComposerSourceSlice";
import {
  handleComposerSourcePaste,
  resolveComposerSourcePosition,
  suppressComposerSourceTrigger,
} from "~/lastcodeComposerSourceHooks";
import type { ComposerDraftContextRecords } from "./composerContextPresentation";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export interface ComposerPromptEditorHandle {
  focus: () => void;
  /** Focus at an expanded source offset; the actual document decides which ranges are atoms. */
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  pasteAtCodeBlockEnd: (text: string) => boolean;
  readSelectionRange: () => { start: number; end: number };
  captureAttachmentInsertion: () => ComposerAttachmentInsertion | undefined;
  /** Skips the wait when `draftKey` is given and the editor shows another draft. */
  waitForComposition: (signal: AbortSignal, draftKey?: string) => Promise<void> | undefined;
  requestSelectionRange: (value: string, range: { start: number; end: number }) => void;
  requestCitationComment: (request: ComposerCitationCommentRequest) => void;
  readSnapshot: () => {
    value: string;
    /** Actual document offset, counting each current atom as one position. */
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  };
  isCaretOnVisualEdge: (edge: "start" | "end") => boolean;
}

export interface ComposerPromptEditorProps {
  draftKey?: string;
  /** The value is a question answer that temporarily replaces the draft. */
  answeringQuestion?: boolean;
  value: string;
  /** Expanded source offset, independent of whether a token currently renders as an atom. */
  cursor: number;
  richTextEnabled?: boolean;
  literalText?: boolean;
  contextRecords: ComposerDraftContextRecords;
  buildContextClipboardFragment?:
    | ((contextIds: ReadonlyArray<string>) => string | null)
    | undefined;
  importContextFragment?:
    | ((fragment: ComposerContextClipboardFragment) => ReadonlyMap<string, string>)
    | undefined;
  skills: ReadonlyArray<ServerProviderSkill>;
  disabled: boolean;
  workspaceUnavailable?: boolean;
  placeholder: string;
  /** Rendered after the placeholder text, such as a key hint. */
  placeholderSuffix?: ReactNode;
  ariaLabel?: string | undefined;
  suggestionListId?: string | undefined;
  activeSuggestionId?: string | undefined;
  isPathQueryActive?: () => boolean;
  containerClassName?: string;
  className?: string;
  placeholderClassName?: string;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
    /** False when only the caret or selection moved. Composition end refreshes suggestions. */
    textChanged: boolean,
    /** True when the change came from undo or redo. */
    fromHistory?: boolean,
  ) => void;
  onVisibleSelectionChange?: () => void;
  onCommandKeyDown?: (key: string, event: KeyboardEvent, isTaskItem?: boolean) => boolean;
  onPageScrollKeyDown?: (key: TimelineScrollKey, repeat: boolean) => boolean;
  onPageScrollKeyUp?: (key: string) => void;
  onPageScrollRelease?: () => void;
  onCitationSubmitAndSend?: () => boolean;
  /** Saves unsaved citation text into draftKey's replacedValue when a rewrite or draft switch replaces the document. */
  onCitationDraftSave?: (replacedValue: string, savedValue: string, draftKey: string) => void;
  /** Stored draft accessors so citation-comment dictation survives switching threads. */
  citationVoiceDraft?: ComposerCitationVoiceDraft | undefined;
  onPaste: (
    event: React.ClipboardEvent<HTMLElement>,
    readClipboard: (plainTextOnly: boolean) => PastedComposerClipboard,
  ) => void;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

export type ComposerCitationCommentRequest = {
  previousValue: string;
  value: string;
  citationStart: number;
  sourceAnchor: AssistantCitationSourceAnchor;
  insertedSpaces: CitationInsertedSpaces;
};

type ComposerCitationVoiceDraft = {
  readonly ownerScope?: string | undefined;
  readonly label: string | null;
  readonly readPrompt: () => string | null;
  readonly commitPrompt: (nextPrompt: string) => void;
  readonly open: () => void;
};

type CitationInsertedSpaces = { before: boolean; after: boolean };

type OpenCitationComment = {
  key: string;
  sourceAnchor?: AssistantCitationSourceAnchor;
  removeOnCancel?: CitationInsertedSpaces;
  voiceIdentity?: AssistantCitationOccurrence | undefined;
};

const ComposerCitationCommentContext = createContext<{
  draftKey: string;
  citationVoiceDraft?: ComposerCitationVoiceDraft | undefined;
  openComment: OpenCitationComment | null;
  onOpenChange: (
    citeKey: string,
    open: boolean,
    voiceIdentity?: AssistantCitationOccurrence | undefined,
  ) => void;
  onDraftChange: (citeKey: string, comment: string) => void;
  onSubmitAndSend: () => boolean;
}>({
  draftKey: "",
  openComment: null,
  onOpenChange: () => {},
  onDraftChange: () => {},
  onSubmitAndSend: () => false,
});

function resolveCitationVoiceIdentityAtRun(
  map: RichDocMap,
  run: Readonly<RichRun>,
  citation: AssistantCitation | undefined,
): AssistantCitationOccurrence | undefined {
  if (!citation) return undefined;
  return findAssistantCitationOccurrence(map.value, run.mdStart, citation) ?? undefined;
}

function resolveAssistantCitationOccurrence(
  doc: ProseMirrorNode,
  citeKey: string,
): AssistantCitationOccurrence | undefined {
  const [target] = findChildren(
    doc,
    (candidate) =>
      candidate.type.name === "composer-citation" && candidate.attrs.citeKey === citeKey,
  );
  if (!target) return undefined;
  const map = serializeEditorDoc(doc);
  const run = map.runs.find(
    (entry) =>
      entry.kind === "token" &&
      entry.nodeName === "composer-citation" &&
      entry.pmPos === target.pos,
  );
  if (!run) return undefined;
  return resolveCitationVoiceIdentityAtRun(
    map,
    run,
    target.node.attrs.citation as AssistantCitation,
  );
}

const RichComposerSkillsContext = createContext<ReadonlyArray<ServerProviderSkill>>([]);

const SURROUND_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "'": "'",
  '"': '"',
  "“": "”",
  "`": "`",
  "<": ">",
  "«": "»",
  "*": "*",
  _: "_",
};

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

const CHIP_NODE_SELECTION_CLASS_NAME =
  "relative inline-flex min-w-0 max-w-full select-none items-baseline data-[composer-chip-selected]:after:pointer-events-none data-[composer-chip-selected]:after:absolute data-[composer-chip-selected]:after:inset-0 data-[composer-chip-selected]:after:rounded-sm data-[composer-chip-selected]:after:bg-[Highlight] data-[composer-chip-selected]:after:opacity-30 data-[composer-chip-selected]:after:content-['']";

const ComposerSecretExtension = Node.create({
  name: "composer-secret",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { name: { default: "" }, source: { default: "" } };
  },
  renderHTML({ node }) {
    return ["span", {}, node.attrs.source];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSecretNodeView);
  },
});

function ComposerSecretNodeView({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SavedSecretChip name={node.attrs.name} />
    </NodeViewWrapper>
  );
}

const ComposerMentionExtension = Node.create({
  name: "composer-mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      path: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-mention]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-mention": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerMentionNodeView);
  },
});

function ComposerMentionNodeView({ node }: NodeViewProps) {
  const gt = useGT();
  const actions = use(ComposerContextActionsContext);
  const path = (node.attrs.path as string) ?? "";
  const nativeDrag = useNativeFileDrag(actions.environmentId, () =>
    resolvePathLinkTarget(path, actions.cwd ?? ""),
  );
  const chip = (
    <ContextChip
      {...nativeDrag}
      kind={documentChipKindForFileName(path) ?? "mention"}
      dir="ltr"
      render={<button type="button" />}
      onClick={() => actions.openMention(path)}
      aria-label={gt`Preview ${{ path }}`}
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
    >
      <FileTagChipContent
        path={path}
        environmentId={actions.environmentId}
        cwd={actions.cwd}
        label={fileDisplayName(path)}
        theme={resolvedThemeFromDocument()}
      />
    </ContextChip>
  );
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SharedTooltipTrigger
        render={chip}
        label={
          <>
            <WorkspaceEntryTooltip
              path={path}
              environmentId={actions.environmentId}
              cwd={actions.cwd}
            />
          </>
        }
        className="pointer-events-auto"
      />
    </NodeViewWrapper>
  );
}

const ComposerSkillExtension = Node.create({
  name: "composer-skill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-skill]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-skill": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSkillNodeView);
  },
});

function ComposerModelNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <ModelMentionChip
        environmentId={actions.environmentId}
        instanceId={String(node.attrs.instanceId)}
        model={String(node.attrs.model)}
        source={String(node.attrs.source)}
      />
    </NodeViewWrapper>
  );
}

/** `model:<instance>/<model>` from the `@` menu; `source` is the exact prompt text. */
const ComposerModelExtension = Node.create({
  name: "composer-model",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-model]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-model": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerModelNodeView);
  },
});

/** Chip presentation for `$name`, or null when the provider does not offer it to users. */
function composerSkillMeta(
  skills: ReadonlyArray<ServerProviderSkill>,
  name: string,
): SkillMeta | null {
  const skill = skills.find(
    (candidate) => candidate.name === name && isProviderSkillUserInvocable(candidate),
  );
  if (!skill) return null;
  const shortDescription = skill.shortDescription?.trim();
  return {
    label: formatProviderSkillDisplayName(skill),
    description: shortDescription || skill.description?.trim() || null,
  };
}

function ComposerSkillNodeView({ node }: NodeViewProps) {
  const actions = use(ComposerContextActionsContext);
  const skills = use(RichComposerSkillsContext);
  const skillName = (node.attrs.skillName as string) ?? "";
  const skillDescription = (node.attrs.skillDescription as string | null) ?? null;
  const skill = skills.find(
    (candidate) => candidate.name === skillName && isProviderSkillUserInvocable(candidate),
  );
  // The node outlives a provider switch, so its stored label can be another provider's.
  const skillLabel = skill
    ? formatProviderSkillDisplayName(skill)
    : (node.attrs.skillLabel as string) || skillName;
  return (
    <NodeViewWrapper as="span" className={CHIP_NODE_SELECTION_CLASS_NAME}>
      <SkillChipPopover
        label={skillLabel}
        description={skill ? skillPopoverDescription(skill) : skillDescription}
        onViewInstructions={
          skill?.path && providerSkillHasFile(skill) && actions.environmentId
            ? () => actions.openMention(skill.path)
            : undefined
        }
      />
    </NodeViewWrapper>
  );
}

const ComposerCitationExtension = Node.create({
  name: "composer-citation",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-citation]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-citation": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerCitationNodeView);
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // Tiptap hands a mousedown on the source link to ProseMirror, which would select the
            // chip, so the next keystroke would replace the citation.
            mousedown: (_view, event) =>
              event.target instanceof Element &&
              event.target.closest("[data-composer-citation-chip] a[href]") !== null,
          },
        },
      }),
    ];
  },
});

function ComposerCitationNodeView({ node, editor, getPos }: NodeViewProps) {
  const commentContext = use(ComposerCitationCommentContext);
  const citation = node.attrs.citation as AssistantCitation;
  const citeKey = node.attrs.citeKey as string;
  const commentTarget =
    commentContext.openComment?.key === citeKey ? commentContext.openComment : null;
  const citationVoiceDraft = commentContext.citationVoiceDraft;
  const voiceIdentity = commentTarget?.voiceIdentity;
  const speechTarget: AssistantCitationSpeechTarget | undefined =
    voiceIdentity && citationVoiceDraft
      ? {
          ownerKey: JSON.stringify([
            "citation",
            citationVoiceDraft.ownerScope ?? commentContext.draftKey,
            voiceIdentity.baseHref,
            voiceIdentity.index,
          ]),
          label: citationVoiceDraft.label,
          persistentDraft: {
            readStoredText: () => {
              const storedPrompt = citationVoiceDraft.readPrompt();
              return storedPrompt === null
                ? null
                : readStoredAssistantCitationComment(storedPrompt, voiceIdentity);
            },
            commitStoredText: (text) => {
              const storedPrompt = citationVoiceDraft.readPrompt();
              if (storedPrompt === null) return;
              const nextPrompt = writeStoredAssistantCitationComment(
                storedPrompt,
                voiceIdentity,
                text,
              );
              if (nextPrompt === null) {
                if (text.trim().length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
                  // Surface a finish error on the voice controller instead of silently dropping an over-limit comment.
                  throw new Error("Citation comment exceeds maximum length.");
                }
                return;
              }
              if (nextPrompt !== storedPrompt) {
                citationVoiceDraft.commitPrompt(nextPrompt);
              }
            },
            open: citationVoiceDraft.open,
          },
        }
      : undefined;

  const nodePos = () => {
    const pos = typeof getPos === "function" ? getPos() : null;
    return typeof pos === "number" ? pos : null;
  };

  const onSaveComment = (comment: string): boolean => {
    if (!editor.isEditable) return false;
    const pos = nodePos();
    if (pos === null) return false;
    const current = editor.state.doc.nodeAt(pos);
    if (!current || current.type.name !== "composer-citation") return false;
    const currentCitation = current.attrs.citation as AssistantCitation;
    const next = withAssistantCitationComment(currentCitation, comment);
    // An unchanged comment would still record an undo step that does nothing.
    if (next.comment === currentCitation.comment) return true;
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
      ...current.attrs,
      citation: next,
      source: serializeAssistantCitation(next),
    });
    editor.view.dispatch(tr);
    return true;
  };

  const removeOnCancel = commentTarget?.removeOnCancel;
  const onRemove = () => {
    if (!removeOnCancel) return;
    const pos = nodePos();
    if (pos === null) return;
    const { doc } = editor.state;
    const current = doc.nodeAt(pos);
    if (!current) return;
    const end = pos + current.nodeSize;
    const from = removeOnCancel.before && doc.textBetween(pos - 1, pos) === " " ? pos - 1 : pos;
    const to = removeOnCancel.after && doc.textBetween(end, end + 1) === " " ? end + 1 : end;
    // A read-only composer (dictation) can still receive a new citation, so Cancel must undo it.
    const chain = editor.chain();
    (editor.isEditable ? chain.focus() : chain).deleteRange({ from, to }).run();
  };

  const sentRef = useRef(false);
  const onRestoreFocus = () => {
    const sent = sentRef.current;
    sentRef.current = false;
    if (!editor.isEditable) return;
    const pos = nodePos();
    const current = pos === null ? null : editor.state.doc.nodeAt(pos);
    if (pos === null || current?.type.name !== "composer-citation") {
      if (sent) editor.view.focus();
      return;
    }
    // Cite ends the text with a space after the chip; typing before it glues the words to the citation.
    // Mid-text, skipping the space would glue them to the next word instead.
    const end = pos + current.nodeSize;
    const { doc } = editor.state;
    const trailingSpace =
      doc.textBetween(end, end + 1) === " " && doc.resolve(end).end() === end + 1;
    const caret = trailingSpace ? end + 1 : end;
    // The send's controlled rewrite may still be pending; emitting this caret move would restore the old prompt.
    editor.chain().setMeta(SILENT_SELECTION_META, sent).focus(caret).run();
  };

  return (
    <NodeViewWrapper
      as="span"
      className={CHIP_NODE_SELECTION_CLASS_NAME}
      contentEditable={false}
      spellCheck={false}
      data-composer-citation-chip="true"
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        if (
          !editor.isEditable ||
          event.key !== "Tab" ||
          event.shiftKey ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey ||
          !(event.target instanceof HTMLElement) ||
          event.target.dataset.citationCommentTrigger === undefined
        ) {
          return;
        }
        event.preventDefault();
        onRestoreFocus();
      }}
    >
      <AssistantCitationChip
        citation={citation}
        commentEditor={{
          open: commentTarget !== null,
          sourceAnchor: commentTarget?.sourceAnchor,
          speechTarget,
          onOpenChange: (open) => {
            if (open && !editor.isEditable) return;
            commentContext.onOpenChange(
              citeKey,
              open,
              open ? resolveAssistantCitationOccurrence(editor.state.doc, citeKey) : undefined,
            );
          },
          ...(removeOnCancel ? { onCancel: onRemove } : {}),
          onSave: onSaveComment,
          onDraftChange: (comment) => commentContext.onDraftChange(citeKey, comment),
          onSaveAndSend: (comment) => {
            if (!onSaveComment(comment)) return false;
            sentRef.current = commentContext.onSubmitAndSend();
            return true;
          },
          onRestoreFocus,
        }}
      />
    </NodeViewWrapper>
  );
}

const ComposerContextReferenceExtension = Node.create({
  name: "composer-context-reference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-composer-context-reference]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { "data-composer-context-reference": "", ...HTMLAttributes }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerContextReferenceNodeView);
  },
});

function ComposerContextReferenceNodeView({ node, editor, getPos, deleteNode }: NodeViewProps) {
  return (
    <NodeViewWrapper
      as="span"
      className={CHIP_NODE_SELECTION_CLASS_NAME}
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        // Paste and drop still add chips while dictation makes the editor read-only; a focused chip removes itself.
        if (
          editor.isEditable ||
          (event.key !== "Backspace" && event.key !== "Delete") ||
          !(event.target instanceof globalThis.Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        const pos = typeof getPos === "function" ? getPos() : null;
        if (typeof pos !== "number") return;
        event.preventDefault();
        editor.commands.deleteRange({ from: pos, to: pos + node.nodeSize });
      }}
    >
      <ComposerContextReferenceChip
        onRemove={deleteNode}
        kind={(node.attrs.kind as string) ?? ""}
        contextId={(node.attrs.contextId as string) ?? ""}
        label={(node.attrs.label as string) ?? ""}
      />
    </NodeViewWrapper>
  );
}

/** Source offsets include visible and hidden delimiters, so inspect the whole code span. */
function isComposerSelectionInInlineCode(state: EditorState): boolean {
  const preview = composerLivePreviewKey.getState(state);
  if (!preview?.source.includes("`")) return false;
  const { from, to } = state.selection;
  const start = pmToFlat(preview.map, from);
  const end = pmToFlat(preview.map, to);
  const ranges =
    preview.parsed && !preview.composing
      ? preview.ranges
      : collectMarkdownSourceRanges(preview.source);
  return ranges.inline.some(
    (range) => range.kind === "inlineCode" && start >= range.contentFrom && end <= range.contentTo,
  );
}

function shouldPastePlainText(state: EditorState): boolean {
  return isComposerCaretInFence(state) || isComposerSelectionInInlineCode(state);
}

function isComposingSelectAll(view: EditorView, event: KeyboardEvent) {
  if (!view.editable || !view.composing || event.defaultPrevented || event.repeat) return false;
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  const key = event.key.toLowerCase();
  if (key === "a") return true;
  if (event.code !== "KeyA") return false;
  return event.key === "Process" || (event.key.length === 1 && !/^[a-z]$/.test(key));
}

// macOS can consume Cmd+A to commit marked text while ProseMirror skips its keymap.
const ComposerImeSelectAll = Extension.create({
  name: "composer-ime-select-all",
  addProseMirrorPlugins() {
    if (!isMacPlatform(navigator.platform)) return [];
    let preserveAllSelection = false;
    return [
      new Plugin({
        appendTransaction(transactions, { selection: before }, state) {
          if (!preserveAllSelection) return null;
          if (
            !(before instanceof AllSelection) ||
            transactions.some((tr) => tr.docChanged || tr.getMeta("pointer"))
          ) {
            preserveAllSelection = false;
            return null;
          }
          const { selection: next } = state;
          if (!(next instanceof TextSelection)) return null;
          preserveAllSelection = false;
          // Delayed IME cleanup reads back only text, omitting leading rules included by atStart.
          const range = TextSelection.between(before.$from, before.$to);
          if (next.empty || next.from !== range.from || next.to !== range.to) return null;
          return state.tr.setSelection(new AllSelection(state.doc));
        },
        view(view) {
          const controller = new AbortController();
          const { signal } = controller;
          let generation = 0;
          let pending = false;
          const cancel = ({ type }: Event) => {
            generation++;
            pending = false;
            if (type !== "keyup") preserveAllSelection = false;
          };
          const onKeyDown = (event: KeyboardEvent) => {
            cancel(event);
            pending = isComposingSelectAll(view, event);
          };
          const onCompositionEnd = () => {
            if (!pending) return;
            pending = false;
            const current = generation;
            // ProseMirror queues the final DOM flush in its own compositionend listener.
            queueMicrotask(() => {
              if (current !== generation || signal.aborted || view.isDestroyed) return;
              if (!view.editable || view.composing || !view.hasFocus()) return;
              view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
              preserveAllSelection = view.state.selection instanceof AllSelection;
            });
          };
          for (const type of ["keyup", "blur", "pointerdown", "mousedown", "compositionstart"]) {
            view.dom.addEventListener(type, cancel, { signal });
          }
          view.dom.addEventListener("keydown", onKeyDown, { signal });
          view.dom.addEventListener("compositionend", onCompositionEnd, { signal });
          return { destroy: () => controller.abort() };
        },
      }),
    ];
  },
});

const ChipSelectionPluginKey = new PluginKey<DecorationSet>("composer-chip-range-selection");

/** Highlights chips inside a text selection; their node views draw no native highlight. */
const ComposerChipSelectionExtension = Extension.create({
  name: "composer-chip-range-selection",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: ChipSelectionPluginKey,
        state: {
          init: (_, state) => chipSelectionDecorations(state),
          apply: (tr, old, _, state) =>
            tr.docChanged || tr.selectionSet ? chipSelectionDecorations(state) : old,
        },
        props: {
          decorations: (state) => ChipSelectionPluginKey.getState(state),
          handleDOMEvents: {
            // Chrome's IME skips deleting a range bounded by a user-select: none chip.
            compositionstart: (view) => {
              if (ChipSelectionPluginKey.getState(view.state)?.find().length) {
                view.dispatch(markAsCompositionReplace(view.state.tr.deleteSelection()));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});

function chipSelectionDecorations({ doc, selection }: EditorState): DecorationSet {
  if (selection.empty) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (!node.type.name.startsWith("composer-")) return true;
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, { class: "composer-chip-range-selected" }),
    );
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

// Pausing native caret blink after 15s of rest keeps Chromium's compositor idle when nothing changes.
function installSteadyIdleCaret(editor: TiptapEditor) {
  if (typeof CSS === "undefined" || !CSS.supports?.("caret-animation", "manual")) return;
  const { view } = editor;
  const controller = new AbortController();
  const idleDelayMs = 15_000;
  let timer: number | undefined;
  let activeUntil = 0;

  const clearIdle = () => {
    window.clearTimeout(timer);
    timer = undefined;
    view.dom.removeAttribute("data-idle-caret");
  };

  const settle = () => {
    const remaining = activeUntil - performance.now();
    if (remaining > 0) {
      timer = window.setTimeout(settle, remaining);
      return;
    }
    timer = undefined;
    if (view.hasFocus() && !view.composing) {
      view.dom.setAttribute("data-idle-caret", "");
    }
  };

  const wake = () => {
    activeUntil = performance.now() + idleDelayMs;
    if (timer !== undefined) return;
    view.dom.removeAttribute("data-idle-caret");
    timer = window.setTimeout(settle, idleDelayMs);
  };

  const onSelectionUpdate = () => {
    if (view.hasFocus()) wake();
  };

  for (const eventType of [
    "focus",
    "keydown",
    "pointerdown",
    "beforeinput",
    "compositionstart",
    "compositionend",
  ]) {
    view.dom.addEventListener(eventType, wake, { signal: controller.signal });
  }
  view.dom.addEventListener("blur", clearIdle, { signal: controller.signal });
  editor.on("selectionUpdate", onSelectionUpdate);
  if (view.hasFocus()) wake();

  return () => {
    controller.abort();
    editor.off("selectionUpdate", onSelectionUpdate);
    clearIdle();
  };
}

const SILENT_SELECTION_META = "composerSilentSelection";

const questionAnswerKey = (draftKey: string) => `${draftKey}\u0000answer`;
// A question answer is temporary, and each request starts a fresh one.
const isPersistentDraftKey = (draftKey: string) =>
  draftKey.length > 0 && !draftKey.endsWith("\u0000answer");

function replaceSkillChips(
  editor: TiptapEditor,
  replacements: ReturnType<typeof skillChipReplacements>,
): void {
  const transaction = editor.state.tr.setMeta("addToHistory", false);
  for (const { from, to, node } of replacements) transaction.replaceWith(from, to, node);
  editor.view.dispatch(transaction);
}

export function ComposerPromptEditorTiptap(props: ComposerPromptEditorProps) {
  const restoreFocusRef = useRef(false);
  return (
    <ComposerPromptEditorTiptapInner
      key={props.literalText ? "literal" : "source"}
      {...props}
      restoreFocusRef={restoreFocusRef}
    />
  );
}

/** Decide grouping in dispatch middleware before the history plugin applies the transaction. */
const ComposerUndoGroupingExtension = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "composer-undo-grouping",
  addStorage() {
    return { previous: null };
  },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(transaction, this.storage.previous);
    next(transaction);
  },
});

// Tiptap extension hooks keep a stable config identity across React renders.
const COMPOSER_EXTENSIONS = [
  StarterKit.configure({
    blockquote: false,
    bulletList: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    listItem: false,
    link: false,
    orderedList: false,
    underline: false,
    dropcursor: false,
    gapcursor: false,
    trailingNode: false,
    code: false,
    // Source paragraphs need no list keymap.
    listKeymap: false,
    undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
    // Plain mode has no marks: typed markers stay literal characters.
    bold: false,
    italic: false,
    strike: false,
    paragraph: false,
  }),
  // Ctrl/Cmd+click would node-select and outline the whole line (Wispr Flow holds Ctrl to dictate).
  Paragraph.extend({ selectable: false }),
  ComposerUndoGroupingExtension,
  ComposerSourceTextDirectionExtension,
  ComposerMentionExtension,
  ComposerSecretExtension,
  ComposerSkillExtension,
  ComposerModelExtension,
  ComposerCitationExtension,
  ComposerContextReferenceExtension,
  ComposerChipSelectionExtension,
  ComposerImeSelectAll,
  ComposerLivePreviewExtension,
  composerCodeBlockHighlight({
    resolveTheme: () => resolveDiffThemeName(resolvedThemeFromDocument()),
  }),
];

function clampEditorCursor(text: string, position: number): number {
  return Math.max(
    0,
    Math.min(text.length, Number.isFinite(position) ? Math.floor(position) : text.length),
  );
}

function ComposerPromptEditorTiptapInner(
  props: ComposerPromptEditorProps & {
    restoreFocusRef: RefObject<boolean>;
  },
) {
  const {
    value,
    cursor,
    richTextEnabled,
    literalText = false,
    contextRecords,
    buildContextClipboardFragment,
    importContextFragment,
    skills,
    disabled,
    workspaceUnavailable = false,
    placeholder,
    ariaLabel,
    suggestionListId,
    activeSuggestionId,
    isPathQueryActive,
    containerClassName,
    className,
    placeholderClassName,
    placeholderSuffix,
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCitationSubmitAndSend,
    onCitationDraftSave,
    citationVoiceDraft,
    onPaste,
    editorRef,
    restoreFocusRef,
  } = props;
  // Both modes keep Markdown characters as source text.
  const richText = !literalText && (richTextEnabled ?? false);
  const editorMode: ComposerEditorMode = literalText ? "literal" : richText ? "rich" : "plain";

  const latestValueRef = useRef(value);
  // The editor config is built once, so its handlers reach the current callbacks through here.
  const lastKeydownRef = useRef({ code: "", shiftKey: false });
  const readCallbacks = useStableCallback(() => ({
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyDown,
    onPageScrollRelease,
    isPathQueryActive,
    importContextFragment,
  }));

  const { environmentId } = use(ComposerContextActionsContext);
  const modelKeys = useAtomValue(modelMentionKeysAtom(environmentId ?? ""));
  const skillLabelFor = useStableCallback((name: string) =>
    composerSkillMeta(skills, name.startsWith("$") ? name.slice(1) : name),
  );
  const isKnownModel = useStableCallback((instanceId: string, model: string) =>
    modelKeys.has(modelMentionKey(instanceId, model)),
  );

  const initialExpandedCursor = clampEditorCursor(value, cursor);
  // Lazy: an inline read would reparse the whole draft on every render.
  const [initialContextIds] = useState(() => (literalText ? [] : collectInlineContextIds(value)));
  const snapshotRef = useRef({
    value,
    cursor: 0,
    expandedCursor: initialExpandedCursor,
    contextIds: initialContextIds,
  });
  const selectionRangeRef = useRef({ start: initialExpandedCursor, end: initialExpandedCursor });
  const isApplyingControlledUpdateRef = useRef(false);
  const hasAppliedControlledSelectionRef = useRef(false);
  const requestedRangeRef = useRef<{ value: string; start: number; end: number } | null>(null);
  const compositionWaits = useRef(new Set<() => void>());
  const citationRequestRef = useRef<ComposerCitationCommentRequest | null>(null);
  const [openCitation, setOpenCitation] = useState<OpenCitationComment | null>(null);
  const citationDraftRef = useRef<{ key: string; comment: string } | null>(null);
  const [isEmpty, setIsEmpty] = useState(value.length === 0);
  const draftKey = props.answeringQuestion
    ? questionAnswerKey(props.draftKey ?? "")
    : (props.draftKey ?? "");
  const [renderedDraftKey, setRenderedDraftKey] = useState(draftKey);
  if (renderedDraftKey !== draftKey) {
    setRenderedDraftKey(draftKey);
    setOpenCitation(null);
    setIsEmpty(value.length === 0);
  }
  const hiddenThread = use(HiddenThreadContext);
  const appliedDraftKeyRef = useRef(draftKey);
  const draftSetAsideRef = useRef<{ key: string; state: EditorState } | null>(null);

  const citationCommentActions = {
    draftKey,
    citationVoiceDraft,
    openComment: openCitation,
    onOpenChange: (
      nodeKey: string,
      open: boolean,
      voiceIdentity?: AssistantCitationOccurrence | undefined,
    ) => {
      if (!open && citationDraftRef.current?.key === nodeKey) citationDraftRef.current = null;
      setOpenCitation((current) => {
        if (open) {
          if (current?.key === nodeKey) return current;
          return { key: nodeKey, voiceIdentity };
        }
        return current?.key === nodeKey ? null : current;
      });
    },
    onDraftChange: (nodeKey: string, comment: string) => {
      citationDraftRef.current = { key: nodeKey, comment };
    },
    onSubmitAndSend: onCitationSubmitAndSend ?? (() => false),
  };

  const handleEditorChange = (
    updated: TiptapEditor,
    transaction: Transaction,
    refreshSuggestions = false,
  ) => {
    const map = serializeEditorDoc(updated.state.doc);
    const contextIds = literalText ? [] : [...map.contextIds];
    const { from, to } = updated.state.selection;
    const fromFlat = pmToFlat(map, from);
    const toFlat = pmToFlat(map, to);
    const nextValue = map.value;
    const nextCursor = fromFlat;
    const nextExpandedCursor = Math.max(
      0,
      Math.min(map.value.length, flatToMarkdown(map, fromFlat)),
    );
    const nextSelectionRange = {
      start: Math.min(nextExpandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(nextExpandedCursor, flatToMarkdown(map, toFlat)),
    };
    const previousSelectionRange = selectionRangeRef.current;
    selectionRangeRef.current = nextSelectionRange;
    setIsEmpty(nextValue.length === 0);
    const previousSnapshot = snapshotRef.current;
    const snapshotChanged = !(
      previousSnapshot.value === nextValue &&
      previousSnapshot.expandedCursor === nextExpandedCursor &&
      previousSnapshot.contextIds.length === contextIds.length &&
      previousSnapshot.contextIds.every((id, index) => id === contextIds[index])
    );
    if (isApplyingControlledUpdateRef.current || transaction.getMeta(SILENT_SELECTION_META)) return;
    if (!snapshotChanged && !refreshSuggestions) {
      if (didComposerSelectionChangeVisibly(previousSelectionRange, nextSelectionRange)) {
        readCallbacks().onVisibleSelectionChange?.();
      }
      return;
    }
    // Ignore selection-only updates while a controlled rewrite is pending to avoid overwriting the new
    // prompt.
    if (previousSnapshot.value === nextValue && nextValue !== latestValueRef.current) {
      return;
    }
    snapshotRef.current = {
      value: nextValue,
      cursor: nextCursor,
      expandedCursor: nextExpandedCursor,
      contextIds,
    };
    const suppressTrigger =
      suppressComposerSourceTrigger(updated.state, map, literalText) ||
      isComposerSelectionInInlineCode(updated.state);
    readCallbacks().onChange(
      nextValue,
      nextCursor,
      nextExpandedCursor,
      suppressTrigger,
      contextIds,
      refreshSuggestions || previousSnapshot.value !== nextValue,
      isHistoryTransaction(transaction),
    );
  };

  const editorAttributes = {
    // Two relaxed lines are a fractional height; rounded up so the composer, and the banners
    // stacked above it, sit on whole pixels where icons and text render crisp and aligned.
    class: cn(
      "composer-tiptap -m-1 block max-h-52 min-h-[round(up,calc(2lh+--spacing(2)),1px)] overflow-y-auto p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none data-idle-caret:[caret-animation:manual]",
      className,
    ),
    "data-testid": "composer-editor",
    "data-composer-rich-text": richText ? "true" : "false",
    "data-lastcode-source-composer": "true",
    role: "textbox",
    "aria-multiline": "true",
    ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
    ...(disabled ? { "aria-readonly": "true" } : {}),
    ...(workspaceUnavailable ? { "data-workspace-unavailable": "true" } : {}),
    ...(!disabled && suggestionListId
      ? {
          "aria-autocomplete": "list",
          "aria-haspopup": "listbox",
          ...(activeSuggestionId
            ? {
                "aria-controls": suggestionListId,
                "aria-activedescendant": activeSuggestionId,
              }
            : {}),
        }
      : {}),
    "aria-placeholder": placeholder,
  };

  const capturedPastes = useRef(new WeakMap<ClipboardEvent, PastedComposerClipboard>());

  /** `newLineAt` inserts on a fresh line created at that block boundary, in the same undo step. */
  const insertClipboardText = (
    view: EditorView,
    paste: PastedComposerClipboard,
    newLineAt?: number,
  ): boolean => {
    const { text: pastedText } = paste;
    if (!pastedText) return false;
    const onNewLine = newLineAt !== undefined;
    if (!onNewLine && handleComposerSourcePaste(view, pastedText)) return true;
    const inlineCode = !onNewLine && isComposerSelectionInInlineCode(view.state);
    if (inlineCode && !pastedText.includes("`")) {
      const text = pastedText.replace(/\r\n?|\n/g, " ");
      const { from, to } = view.state.selection;
      view.dispatch(
        markAsClipboardEdit(view.state.tr.insertText(text, from, to), "paste").scrollIntoView(),
      );
      return true;
    }
    const literalPaste = literalText || inlineCode;
    let text = literalPaste
      ? pastedText
      : importPastedComposerText(paste, readCallbacks().importContextFragment);
    const tokens = literalPaste ? [] : collectComposerPromptInlineTokens(`${text}\n`);
    const isChip = (token: (typeof tokens)[number] | undefined) =>
      token?.type === "secret" ||
      token?.type === "mention" ||
      (token?.type === "skill" && skillLabelFor(token.value) !== null) ||
      (token?.type === "model" && isKnownModel(token.instanceId, token.model));
    const lastToken = tokens.at(-1);
    if (isChip(lastToken) && lastToken?.end === text.length) {
      text += " ";
    }
    if (!onNewLine && isChip(tokens[0]) && tokens[0]?.start === 0) {
      const map = serializeEditorDoc(view.state.doc);
      const offset = flatToMarkdown(map, pmToFlat(map, view.state.selection.from));
      if (offset > 0 && !/\s/.test(map.value[offset - 1]!)) text = ` ${text}`;
    }
    if (!onNewLine && tokens.some(isChip)) {
      const map = serializeEditorDoc(view.state.doc);
      const source = resolveComposerSourcePosition(map, {
        document: view.state.selection.from,
      }).source;
      const styles = collectMarkdownSourceRanges(map.value).inline.filter(
        (range) =>
          range.kind !== "inlineCode" && source > range.contentFrom && source < range.contentTo,
      );
      const closes = styles
        .toReversed()
        .map((range) => map.value.slice(range.contentTo, range.to))
        .join("");
      const opens = styles.map((range) => map.value.slice(range.from, range.contentFrom)).join("");
      text = closes + text + opens;
    }
    const { $from } = view.state.selection;
    const lineBefore = onNewLine
      ? ""
      : $from.parent.textBetween(0, $from.parentOffset, undefined, "\uFFFC");
    const literalLength = literalPaste
      ? 0
      : pastedPathQueryLength(lineBefore, text, readCallbacks().isPathQueryActive?.());
    const editorInstance = (view.dom as TiptapEditorHTMLElement).editor;
    if (editorInstance) {
      const source =
        richText && !literalPaste && !onNewLine && text.includes("\n")
          ? serializeEditorDoc(view.state.doc)
          : null;
      const pasteEdit = source
        ? planComposerListOrQuotePaste(
            source.value,
            resolveComposerSourcePosition(source, { document: view.state.selection.from }).source,
            resolveComposerSourcePosition(source, { document: view.state.selection.to }).source,
            text,
            !literalLength,
          )
        : null;
      insertMarkdownParagraphs(
        pasteEdit?.replacement ?? text,
        skillLabelFor,
        {
          literalText: literalPaste,
          literalLength,
          isKnownModel,
        },
        (content) => {
          editorInstance
            .chain()
            .command(({ tr }) => {
              markAsClipboardEdit(tr, "paste");
              if (onNewLine) {
                tr.insert(newLineAt, tr.doc.type.schema.nodes.paragraph!.create());
                tr.setSelection(TextSelection.create(tr.doc, newLineAt + 1));
              } else if (source && pasteEdit) {
                tr.setSelection(
                  TextSelection.create(
                    tr.doc,
                    resolveComposerSourcePosition(source, { source: pasteEdit.start }).document,
                    resolveComposerSourcePosition(source, { source: pasteEdit.end }).document,
                  ),
                );
              }
              return true;
            })
            .command(({ tr, commands }) => {
              const nodes = Array.isArray(content)
                ? content.map((json) => tr.doc.type.schema.nodeFromJSON(json))
                : [];
              if (nodes.length < 2 || !nodes.every((node) => node.isTextblock)) {
                return commands.insertContent(content);
              }
              // Open paragraph edges join pasted lines to the text on either side of the caret.
              tr.replaceSelection(new Slice(Fragment.from(nodes), 1, 1));
              return true;
            })
            .command(({ tr }) => {
              if (pasteEdit) {
                const map = serializeEditorDoc(tr.doc);
                const cursor = resolveComposerSourcePosition(map, {
                  source: pasteEdit.cursorAfter,
                });
                tr.setSelection(TextSelection.create(tr.doc, cursor.document));
              }
              return true;
            })
            .run();
        },
      );
      scrollTiptapCaretIntoView(editorInstance);
    }
    return true;
  };

  const editor = useEditor(
    {
      extensions: COMPOSER_EXTENSIONS,
      editable: !disabled,
      // The composer parses pasted and dropped text itself; paste rules would restyle literal `*`.
      enablePasteRules: false,
      editorProps: {
        attributes: editorAttributes,
        handleDOMEvents: {
          // Chromium shares one document undo stack across inputs, so undoing past another field's
          // edits can fire historyUndo/historyRedo on an unfocused composer.
          beforeinput: (view, event) => {
            if (
              (event.inputType === "historyUndo" || event.inputType === "historyRedo") &&
              !view.hasFocus()
            ) {
              event.preventDefault();
              return true;
            }
            return false;
          },
          // Composer commands keep precedence; otherwise true skips the editor's keymaps without
          // preventDefault, so a bound app command still runs.
          keydown: (view, event) => {
            lastKeydownRef.current = {
              code: event.code,
              shiftKey: event.key === "Enter" && event.shiftKey,
            };
            if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
              // Some browsers drop isComposing mid-composition; keep that Escape from app commands.
              if (view.composing) {
                event.stopPropagation();
                return true;
              }
              if (
                !allowOpenAskEscape(view.dom.ownerDocument, event) &&
                view.someProp("handleKeyDown", (handler) => handler(view, event))
              ) {
                event.preventDefault();
              }
              return true;
            }
            if (!isRichTextFormattingShortcut(event)) return false;
            if (readCallbacks().onCommandKeyDown?.(event.key, event)) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
            return hasCommandForKeyDown(event);
          },
        },
        transformPasted: (slice, view) => normalizeComposerSourceSlice(slice, view.state.schema),
        handleKeyDown: (view, event) => {
          if (isTimelineScrollKey(event.key)) {
            const { onPageScrollKeyDown, onPageScrollRelease } = readCallbacks();
            const key = getTimelinePageScrollKey({
              altKey: event.altKey,
              clientHeight: view.dom.clientHeight,
              composerEmpty: snapshotRef.current.value.length === 0,
              ctrlKey: event.ctrlKey,
              defaultPrevented: event.defaultPrevented,
              isComposing: event.isComposing,
              key: event.key,
              keyCode: event.keyCode,
              metaKey: event.metaKey,
              scrollHeight: view.dom.scrollHeight,
              scrollTop: view.dom.scrollTop,
              shiftKey: event.shiftKey,
            });
            if (key && !hasCommandForKeyDown(event) && onPageScrollKeyDown?.(key, event.repeat)) {
              return true;
            }
            onPageScrollRelease?.();
          }
          // Restore the real code and Shift state when ProseMirror replays mobile Enter.
          const editorWindow = view.dom.ownerDocument.defaultView ?? window;
          if (event.key === "Enter" && !(event instanceof editorWindow.KeyboardEvent)) {
            Object.assign(event, lastKeydownRef.current);
          }
          return handleComposerEditorKeyDown(view, event, richText, readCallbacks);
        },
        handleTextInput: (view, inputFrom, inputTo, text) => {
          if (!richText || view.composing || text.length !== 1) return false;
          const closer = SURROUND_CLOSE[text];
          const { selection } = view.state;
          const textSelection =
            selection instanceof AllSelection
              ? TextSelection.between(selection.$from, selection.$to)
              : selection;
          // Compose preedit updates replace a range even without a user selection.
          // After Select All, a key press reports the document's range and a DOM edit the text's.
          if (
            !closer ||
            !(textSelection instanceof TextSelection) ||
            textSelection.empty ||
            ![selection, textSelection].some(
              (range) => range.from === inputFrom && range.to === inputTo,
            )
          ) {
            return false;
          }
          const { from, to } = textSelection;
          // Typing over a chip replaces it; formatting shortcuts can wrap chips explicitly.
          let touchesSpecial = false;
          view.state.doc.nodesBetween(from, to, (node) => {
            if (node.isAtom && node.isInline && !node.isText) {
              touchesSpecial = true;
              return false;
            }
            return true;
          });
          if (touchesSpecial) return false;
          if (!isComposerCaretInFence(view.state)) {
            const map = serializeEditorDoc(view.state.doc);
            const startMd = flatToMarkdown(map, pmToFlat(map, from));
            const endMd = flatToMarkdown(map, pmToFlat(map, to));
            if (selectionTouchesMentionBoundary(map.value, startMd, endMd)) return false;
          }
          return wrapComposerSourceSelection(view, from, to, text, closer);
        },
        handlePaste: (view, event) => {
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;
          const captured = capturedPastes.current.get(event);
          capturedPastes.current.delete(event);
          const paste =
            captured ??
            readPastedComposerClipboard(
              clipboardData,
              literalText || shouldPastePlainText(view.state),
            );
          if (!captured && clipboardData.files.length > 0 && !paste.context?.records.length)
            return false;
          if (!insertClipboardText(view, paste)) return false;
          event.preventDefault();
          return true;
        },
        handleDrop: (view, event, _slice, moved) => {
          const data = event.dataTransfer;
          // Files and drags that start inside the editor keep ProseMirror's own drop.
          if (moved || view.dragging || !data || data.files.length > 0) return false;
          const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (!target || !readPastedPlainText(data)) return false;
          let pos = target.pos;
          const $target = view.state.doc.resolve(pos);
          if (!$target.parent.inlineContent) {
            // Between blocks, fill an adjacent empty paragraph (the padding of an empty composer) or start
            // a new line at the drop point; a nearby selection would replace or join a block.
            const isEmptyParagraph = (node: typeof $target.nodeAfter) =>
              node?.type.name === "paragraph" && node.content.size === 0;
            if (isEmptyParagraph($target.nodeAfter)) pos += 1;
            else if (isEmptyParagraph($target.nodeBefore)) pos -= 1;
            else {
              const index = $target.index();
              const paragraph = view.state.schema.nodes.paragraph!;
              // Between list items a paragraph does not fit; ProseMirror's drop adds an item there.
              if (!$target.parent.canReplaceWith(index, index, paragraph)) return false;
              view.focus();
              return insertClipboardText(view, readPastedComposerClipboard(data, literalText), pos);
            }
          }
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
          // Handling the drop skips ProseMirror's own focus call.
          view.focus();
          return insertClipboardText(
            view,
            readPastedComposerClipboard(data, literalText || shouldPastePlainText(view.state)),
          );
        },
      },
      onTransaction: ({ editor: updated, transaction }) => {
        const meta = transaction.getMeta(composerLivePreviewKey) as
          | { composing?: boolean }
          | undefined;
        if (meta?.composing === false) handleEditorChange(updated, transaction, true);
      },
      onUpdate: ({ editor: updated, transaction }) => {
        // Undo can restore a chip for a skill or model the environment no longer offers.
        if (!literalText && isHistoryTransaction(transaction)) {
          const stale = skillChipReplacements(
            updated.state.doc,
            skillLabelFor,
            isKnownModel,
          ).filter(({ node }) => node.isText);
          if (stale.length > 0) {
            replaceSkillChips(updated, stale);
            return;
          }
        }
        handleEditorChange(updated, transaction);
      },
      onSelectionUpdate: ({ editor: updated, transaction }) => {
        handleEditorChange(updated, transaction);
      },
    },
    [],
  );

  const onClipboardPasteCapture = (event: React.ClipboardEvent<HTMLElement>) => {
    onPaste(event, (plainTextOnly) => {
      const paste = readPastedComposerClipboard(
        event.clipboardData,
        plainTextOnly || literalText || (editor !== null && shouldPastePlainText(editor.state)),
      );
      capturedPastes.current.set(event.nativeEvent, paste);
      return paste;
    });
  };
  const onClipboardPasteCaptureStable = useStableCallback(onClipboardPasteCapture);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses native caret blinking after 15s idle in the focused editor DOM
  useEffect(() => {
    if (editor) return installSteadyIdleCaret(editor);
  }, [editor]);

  const resumeEditingFocusRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves native selection focus across temporarily making the editor read-only for dictation
  useEffect(() => {
    if (!editor) return;
    if (disabled && editor.isEditable) resumeEditingFocusRef.current = editor.view.hasFocus();
    editor.setEditable(!disabled);
    if (!resumeEditingFocusRef.current) return;

    const editorDom = editor.view.dom;
    const ownerDocument = editorDom.ownerDocument;
    if (disabled) {
      const cancelFocusRestore = (event: FocusEvent) => {
        if (!event.composedPath().includes(editorDom)) {
          resumeEditingFocusRef.current = false;
        }
      };
      ownerDocument.addEventListener("focusin", cancelFocusRestore, true);
      return () => ownerDocument.removeEventListener("focusin", cancelFocusRestore, true);
    }

    resumeEditingFocusRef.current = false;
    if (
      ownerDocument.activeElement === ownerDocument.body ||
      ownerDocument.activeElement === editorDom
    ) {
      editor.view.focus();
    }
  }, [disabled, editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the imperative ProseMirror live-preview plugin before layout using the committed rich-text and editable settings
  useLayoutEffect(() => {
    if (!editor) return;
    const current = composerLivePreviewKey.getState(editor.state);
    if (current?.enabled === richText && current.editable === !disabled) return;
    editor.view.dispatch(
      editor.state.tr
        .setMeta(composerLivePreviewKey, { enabled: richText, editable: !disabled })
        .setMeta("addToHistory", false),
    );
  }, [disabled, editor, richText]);

  // Push attributes before layout measurements; Tiptap updates them later in a passive effect.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes DOM attributes into the ProseMirror view before layout measurements read them
  useLayoutEffect(() => {
    if (!editor?.isInitialized) return;
    editor.view.setProps({ attributes: editorAttributes });
  }, [editor, editorAttributes]);

  const readSnapshot = () => {
    const snapshot = snapshotRef.current;
    if (!editor) return snapshot;
    const map = serializeEditorDoc(editor.state.doc);
    const { from, to } = editor.state.selection;
    const position = resolveComposerSourcePosition(map, { document: from });
    const next: typeof snapshot = {
      value: map.value,
      cursor: position.flat,
      expandedCursor: position.source,
      contextIds: literalText ? [] : [...map.contextIds],
    };
    const toFlat = pmToFlat(map, to);
    selectionRangeRef.current = {
      start: Math.min(next.expandedCursor, flatToMarkdown(map, toFlat)),
      end: Math.max(next.expandedCursor, flatToMarkdown(map, toFlat)),
    };
    snapshotRef.current = next;
    return next;
  };

  // Save citation drafts before controlled rewrites unmount their node views.
  const saveCitationDraft = useEffectEvent(
    (
      current: TiptapEditor,
      replaced: string,
      key: string,
      applyMode: "none" | "state" | "view" = "none",
    ): EditorState => {
      const draft = citationDraftRef.current;
      citationDraftRef.current = null;
      if (!draft || !onCitationDraftSave) return current.state;
      const [target] = findChildren(
        current.state.doc,
        (node) => node.type.name === "composer-citation" && node.attrs.citeKey === draft.key,
      );
      if (!target) return current.state;
      const { node, pos } = target;
      const citation = node.attrs.citation as AssistantCitation;
      const dismissal = resolveAssistantCitationCommentDismissal({
        reason: "none",
        draft: draft.comment,
        savedComment: citation.comment,
      });
      if (dismissal.kind !== "commit") return current.state;
      const next = withAssistantCitationComment(citation, dismissal.comment);
      const tr = current.state.tr
        .setNodeMarkup(pos, undefined, {
          ...node.attrs,
          citation: next,
          source: serializeAssistantCitation(next),
        })
        .setMeta("addToHistory", false);
      const nextState = applyMode === "state" ? current.state.apply(tr) : current.state;
      if (applyMode === "view") current.view.dispatch(tr);
      onCitationDraftSave(replaced, serializeEditorDoc(tr.doc).value, key);
      return applyMode === "view" ? current.state : nextState;
    },
  );

  // The one place the controlled value reaches the editor. Imperative handlers compare against
  // the committed value, so it is recorded here even before the editor exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the controlled value and cursor into the Tiptap document before paint
  useLayoutEffect(() => {
    latestValueRef.current = value;
    if (!editor) return;
    // Switching threads swaps the draft in this same editor, which is far cheaper than rebuilding
    // it. Caching each draft's EditorState keeps undo isolated per thread while preserving it
    // when returning to a thread.
    const previousDraftKey = appliedDraftKeyRef.current;
    const draftChanged = previousDraftKey !== draftKey;
    if (draftChanged) for (const finish of compositionWaits.current) finish();
    appliedDraftKeyRef.current = draftKey;
    const initialSelection = !hasAppliedControlledSelectionRef.current || draftChanged;
    hasAppliedControlledSelectionRef.current = true;
    const requestedSourceCursor = clampEditorCursor(value, cursor);
    const previousSnapshot = snapshotRef.current;
    const requested = requestedRangeRef.current;
    requestedRangeRef.current = null;
    const range = !draftChanged && requested?.value === value ? requested : null;
    if (
      !range &&
      !initialSelection &&
      previousSnapshot.value === value &&
      previousSnapshot.expandedCursor === requestedSourceCursor
    ) {
      return;
    }
    const start = range?.start ?? requestedSourceCursor;
    const end = range?.end ?? start;
    snapshotRef.current = {
      value,
      cursor,
      expandedCursor: start,
      contextIds: collectInlineContextIds(value),
    };
    selectionRangeRef.current = { start, end };
    setIsEmpty(value.length === 0);
    const rootElement = editor.view.dom;
    const isFocused = rootElement.ownerDocument.activeElement === rootElement;
    if (!range && !initialSelection && previousSnapshot.value === value && !isFocused) return;

    const restoreSavedDraftState = (localSetAside: { key: string; state: EditorState } | null) => {
      if (isPersistentDraftKey(draftKey)) {
        return restoreComposerDraftEditorState({
          draftKey,
          mode: editorMode,
          expectedValue: value,
          serialize: (state) => serializeEditorDoc(state.doc).value,
          targetSchema: editor.schema,
          targetPlugins: editor.state.plugins,
        });
      }
      if (
        localSetAside?.key === draftKey &&
        serializeEditorDoc(localSetAside.state.doc).value === value
      ) {
        return localSetAside.state.reconfigure({ plugins: editor.state.plugins });
      }
      return null;
    };

    // Initialize the preview before setting the new caret or publishing a draft snapshot.
    const updateDraftState = (state: EditorState) => {
      editor.view.updateState(
        state.apply(
          state.tr.setMeta(composerLivePreviewKey, { enabled: richText, editable: !disabled }),
        ),
      );
    };
    const createDraftState = () =>
      EditorState.create({
        doc: editor.schema.nodeFromJSON(
          buildDocJson(value, skillLabelFor, { styling: richText, literalText, isKnownModel }),
        ),
        plugins: editor.state.plugins,
      });
    const applyRestoredHistoryState = (restoredState: EditorState) => {
      updateDraftState(restoredState);
      // Edits from another draft or answer were grouped last, so the next edit starts its own step.
      editor.view.dispatch(closeHistory(editor.state.tr));
      const replacements = skillChipReplacements(editor.state.doc, skillLabelFor, isKnownModel);
      if (replacements.length > 0) replaceSkillChips(editor, replacements);
    };

    isApplyingControlledUpdateRef.current = true;
    const pendingCitation =
      !draftChanged && citationRequestRef.current?.value === value
        ? citationRequestRef.current
        : null;
    if (draftChanged) {
      const localSetAside = draftSetAsideRef.current;
      draftSetAsideRef.current = null;
      citationRequestRef.current = null;
      const keepsLocalSetAside =
        !isPersistentDraftKey(previousDraftKey) && draftKey === questionAnswerKey(previousDraftKey);
      const outgoingState = saveCitationDraft(
        editor,
        previousSnapshot.value,
        previousDraftKey,
        isPersistentDraftKey(previousDraftKey) || keepsLocalSetAside ? "state" : "none",
      );
      if (isPersistentDraftKey(previousDraftKey)) {
        saveComposerDraftEditorState(previousDraftKey, outgoingState, editorMode);
      } else if (keepsLocalSetAside) {
        draftSetAsideRef.current = { key: previousDraftKey, state: outgoingState };
      }
      const restoredState = restoreSavedDraftState(localSetAside);
      if (restoredState) {
        applyRestoredHistoryState(restoredState);
      } else {
        updateDraftState(createDraftState());
      }
    } else if (initialSelection) {
      const restoredState = restoreSavedDraftState(null);
      if (restoredState) {
        applyRestoredHistoryState(restoredState);
      } else if (value.length > 0) {
        // Hydrate initial drafts here instead of passing content to useEditor, which would rebuild doc JSON on every render.
        updateDraftState(createDraftState());
      }
    } else if (previousSnapshot.value !== value) {
      saveCitationDraft(editor, previousSnapshot.value, draftKey);
      editor.commands.setContent(
        buildDocJson(value, skillLabelFor, { styling: richText, literalText, isKnownModel }),
        {
          emitUpdate: false,
        },
      );
    }
    const map = serializeEditorDoc(editor.state.doc);
    const {
      flat,
      source: expandedCursor,
      document: documentPosition,
    } = resolveComposerSourcePosition(map, { source: start });
    snapshotRef.current = {
      value: map.value,
      cursor: flat,
      expandedCursor,
      contextIds: literalText ? [] : [...map.contextIds],
    };
    const selectionEnd =
      end === start
        ? { source: expandedCursor, document: documentPosition }
        : resolveComposerSourcePosition(map, { source: end });
    selectionRangeRef.current = { start: expandedCursor, end: selectionEnd.source };
    editor.commands.setTextSelection({ from: documentPosition, to: selectionEnd.document });
    if (isFocused) scrollTiptapCaretIntoView(editor);
    // A redraw later in this commit drops the editor's scroll offset, so reveal on the next frame.
    else if (initialSelection) {
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) revealCaretInEditor(editor);
      });
    }
    if (pendingCitation) {
      citationRequestRef.current = null;
      const target = map.runs.find(
        (run) =>
          run.kind === "token" &&
          run.nodeName === "composer-citation" &&
          run.mdStart === pendingCitation.citationStart,
      );
      if (target) {
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        const citation = (node?.attrs as { citation?: AssistantCitation } | undefined)?.citation;
        if (citeKey) {
          setOpenCitation({
            key: citeKey,
            sourceAnchor: pendingCitation.sourceAnchor,
            removeOnCancel: pendingCitation.insertedSpaces,
            voiceIdentity: resolveCitationVoiceIdentityAtRun(map, target, citation),
          });
        }
      }
    }
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [
    cursor,
    disabled,
    draftKey,
    editor,
    editorMode,
    literalText,
    richText,
    skillLabelFor,
    isKnownModel,
    value,
  ]);

  // KeepAlive threads stay mounted out of sight; save and close any open citation comment before
  // another thread takes the viewport so its portal popover does not float over the active thread.
  const closeCitationForHiddenThread = useEffectEvent((current: TiptapEditor) => {
    // An over-limit comment cannot be saved, so it stays open rather than lose the user's text.
    const draft = citationDraftRef.current;
    if (draft && draft.comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return;
    saveCitationDraft(current, snapshotRef.current.value, appliedDraftKeyRef.current, "view");
    setOpenCitation(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves and closes an open citation comment when its thread moves to the background
  useLayoutEffect(() => {
    if (hiddenThread && editor && !editor.isDestroyed) closeCitationForHiddenThread(editor);
  }, [editor, hiddenThread]);

  const saveOutgoingDraftOnUnmount = useEffectEvent((current: TiptapEditor) => {
    const outgoingKey = appliedDraftKeyRef.current;
    const outgoingState = saveCitationDraft(
      current,
      snapshotRef.current.value,
      outgoingKey,
      isPersistentDraftKey(outgoingKey) ? "state" : "none",
    );
    if (isPersistentDraftKey(outgoingKey)) {
      saveComposerDraftEditorState(outgoingKey, outgoingState, editorMode);
    }
  });

  // Moving between a new-thread draft and a thread remounts the composer, so preserve both an
  // open citation comment and the outgoing draft's undo history before this editor goes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves open citation text and undo history for the outgoing draft when the editor unmounts
  useLayoutEffect(
    () => () => {
      if (editor && !editor.isDestroyed) {
        saveOutgoingDraftOnUnmount(editor);
      }
    },
    [editor],
  );

  // Reconcile loaded or switched provider skills and models without rebuilding citation node views.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces skill and model chip nodes in the Tiptap document when the provider skill or model list loads or changes
  useEffect(() => {
    if (!editor || literalText) return;
    const replacements = skillChipReplacements(
      editor.state.doc,
      (name) => composerSkillMeta(skills, name),
      (instanceId, model) => modelKeys.has(modelMentionKey(instanceId, model)),
    );
    if (replacements.length > 0) replaceSkillChips(editor, replacements);
  }, [editor, literalText, modelKeys, skills]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the mounted editor's visible text anchored while its DOM width changes
  useLayoutEffect(() => {
    if (editor) return preserveReadingPosition(editor.view.dom);
  }, [editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores ProseMirror focus and caret scroll when the keyed editor remounts, capturing focus on teardown
  useLayoutEffect(() => {
    if (!editor) return;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      editor.view.focus();
      scrollTiptapCaretIntoView(editor);
    }
    return () => {
      // Capture focus before the keyed editor's DOM is removed.
      restoreFocusRef.current = editor.view.hasFocus();
      for (const finish of compositionWaits.current) finish();
    };
  }, [editor, restoreFocusRef]);

  const focusAt = (nextCursor: number) => {
    if (!editor) return;
    // view.focus() writes selection immediately; bare DOM focus waits 20ms and can misplace fast dictation.
    editor.view.focus();
    // A newer prompt is waiting to be applied (a chip was just inserted
    // through the store). Reporting the editor's stale text now would
    // overwrite that prompt; the pending rewrite places the caret instead.
    if (snapshotRef.current.value !== latestValueRef.current) return;
    const map = serializeEditorDoc(editor.state.doc);
    const sourceCursor = clampEditorCursor(map.value, nextCursor);
    const {
      flat,
      source: expandedCursor,
      document: documentPosition,
    } = resolveComposerSourcePosition(map, { source: sourceCursor });
    editor.commands.setTextSelection(documentPosition);
    scrollTiptapCaretIntoView(editor);
    if (expandedCursor === snapshotRef.current.expandedCursor) return;
    snapshotRef.current = {
      value: snapshotRef.current.value,
      cursor: flat,
      expandedCursor,
      contextIds: snapshotRef.current.contextIds,
    };
    selectionRangeRef.current = {
      start: snapshotRef.current.expandedCursor,
      end: snapshotRef.current.expandedCursor,
    };
    readCallbacks().onChange(
      snapshotRef.current.value,
      flat,
      snapshotRef.current.expandedCursor,
      literalText,
      snapshotRef.current.contextIds,
      false,
    );
  };

  useImperativeHandle(
    editorRef,
    () => ({
      focus: () => {
        focusAt(readSnapshot().expandedCursor);
      },
      focusAt,
      focusAtEnd: () => {
        focusAt(readSnapshot().value.length);
      },
      pasteAtCodeBlockEnd: (text) => {
        if (!editor?.isEditable || !richText) return false;
        const { view } = editor;
        const preview = composerLivePreviewKey.getState(view.state);
        if (!preview) return false;
        const { source, map } = preview;
        const ranges =
          preview.parsed && !preview.composing
            ? preview.ranges
            : collectMarkdownSourceRanges(source);
        const fence = ranges.fences.at(-1);
        if (!fence || fence.to !== source.length) return false;
        if (!text) return false;

        // Append to the body, before the newline that introduces a closing marker.
        const closed = fence.contentTo < fence.to;
        const emptyClosed = closed && fence.contentFrom === fence.contentTo;
        const openingOnly = !closed && !source.includes("\n", fence.from);
        const offset = closed && !emptyClosed ? fence.contentTo - 1 : fence.contentTo;
        const from = flatToMarkdown(map, offset);
        const pasted = openingOnly ? `\n${text}` : text;
        const insertion = emptyClosed ? `${pasted}\n` : pasted;
        const caret = from + pasted.length;
        view.focus();
        return applyComposerSourceEdit(
          view,
          {
            value: map.value.slice(0, from) + insertion + map.value.slice(from),
            selection: { from: caret, to: caret },
          },
          { from, to: from },
        );
      },
      readSelectionRange: () => {
        readSnapshot();
        return selectionRangeRef.current;
      },
      captureAttachmentInsertion: () =>
        editor
          ? captureComposerSourceAttachmentInsertion(editor, () => appliedDraftKeyRef.current)
          : undefined,
      waitForComposition: (signal, forDraftKey) => {
        if (forDraftKey !== undefined && forDraftKey !== props.draftKey) return;
        if (!editor || editor.isDestroyed || !editor.view.composing || signal.aborted) return;
        const { dom } = editor.view;
        return new Promise<void>((resolve) => {
          const finish = () => {
            dom.removeEventListener("compositionend", finish);
            signal.removeEventListener("abort", finish);
            compositionWaits.current.delete(finish);
            resolve();
          };
          compositionWaits.current.add(finish);
          // ProseMirror queues its final DOM flush before this listener resumes the draft read.
          dom.addEventListener("compositionend", finish);
          signal.addEventListener("abort", finish);
        });
      },
      requestSelectionRange: (value, range) => {
        requestedRangeRef.current = { value, ...range };
      },
      requestCitationComment: (request) => {
        citationRequestRef.current = request;
        if (!editor) return;
        const map = serializeEditorDoc(editor.state.doc);
        if (map.value !== request.value) return;
        const target = map.runs.find(
          (run) =>
            run.kind === "token" &&
            run.nodeName === "composer-citation" &&
            run.mdStart === request.citationStart,
        );
        if (!target) return;
        const node = editor.state.doc.nodeAt(target.pmPos);
        const citeKey = (node?.attrs as { citeKey?: string } | undefined)?.citeKey;
        const citation = (node?.attrs as { citation?: AssistantCitation } | undefined)?.citation;
        if (citeKey) {
          citationRequestRef.current = null;
          setOpenCitation({
            key: citeKey,
            sourceAnchor: request.sourceAnchor,
            removeOnCancel: request.insertedSpaces,
            voiceIdentity: resolveCitationVoiceIdentityAtRun(map, target, citation),
          });
        }
      },
      readSnapshot,
      isCaretOnVisualEdge: (edge) => {
        const snapshot = readSnapshot();
        if (snapshot.value.length === 0) return true;
        const beforeCaret = snapshot.value.slice(0, snapshot.expandedCursor);
        const afterCaret = snapshot.value.slice(snapshot.expandedCursor);
        if (edge === "start" ? beforeCaret.includes("\n") : afterCaret.includes("\n")) {
          return false;
        }
        const rootElement = editor?.view.dom;
        const selection = rootElement?.ownerDocument.getSelection();
        if (
          !rootElement ||
          !selection ||
          !selection.isCollapsed ||
          selection.rangeCount === 0 ||
          !selection.anchorNode ||
          !rootElement.contains(selection.anchorNode)
        ) {
          return false;
        }
        const caretRect = caretLineRect(selection.getRangeAt(0), edge);
        if (!caretRect) return false;
        const edgeElement =
          edge === "start" ? rootElement.firstElementChild : rootElement.lastElementChild;
        const edgeRect = (edgeElement ?? rootElement).getBoundingClientRect();
        const threshold = caretRect.height / 2;
        return edge === "start"
          ? caretRect.top - edgeRect.top < threshold
          : edgeRect.bottom - caretRect.bottom < threshold;
      },
    }),
    [editor, focusAt, literalText, props.draftKey, readSnapshot, richText],
  );

  const handleCopyCut = (event: React.ClipboardEvent, cut: boolean) => {
    const build = buildContextClipboardFragment;
    if (!editor || (cut && !editor.isEditable)) return;
    const clipboardData = event.clipboardData;
    const { from, to } = editor.state.selection;
    if (from === to) return;
    const text = serializeSelection(editor.state.doc, from, to);
    const contextIds = literalText ? [] : Array.from(new Set(collectInlineContextIds(text)));
    const fragment = contextIds.length > 0 ? build?.(contextIds) : null;
    event.preventDefault();
    clipboardData.setData("text/plain", text);
    if (fragment) {
      clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
      clipboardData.setData("text/html", encodeComposerContextClipboardHtml(text, fragment));
    }
    if (cut) {
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          markAsClipboardEdit(tr, "cut");
          return true;
        })
        .deleteSelection()
        .run();
    }
  };

  return (
    <RichComposerSkillsContext value={skills}>
      <ComposerContextRecordsContext value={contextRecords}>
        <ComposerCitationCommentContext value={citationCommentActions}>
          <div
            className={cn(
              "relative grid grid-cols-[minmax(0,1fr)] font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
              containerClassName,
            )}
          >
            <EditorContent
              editor={editor}
              className="col-start-1 row-start-1"
              onKeyDown={(event) => {
                if (
                  event.key === "Control" ||
                  event.key === "Meta" ||
                  event.key === "Alt" ||
                  event.key === "Shift"
                ) {
                  onPageScrollRelease?.();
                }
              }}
              onKeyUp={(event) => onPageScrollKeyUp?.(event.key)}
              onBlur={onPageScrollRelease}
              onPasteCapture={onClipboardPasteCaptureStable}
              onCopyCapture={(event) => handleCopyCut(event, false)}
              onCutCapture={(event) => handleCopyCut(event, true)}
            />
            {isEmpty && contextRecords.size === 0 && placeholder ? (
              <div
                dir="auto"
                className={cn(
                  "pointer-events-none relative col-start-1 row-start-1 select-none text-start leading-relaxed wrap-break-word text-placeholder",
                  placeholderClassName,
                )}
              >
                {placeholder}
                {placeholderSuffix}
              </div>
            ) : null}
          </div>
        </ComposerCitationCommentContext>
      </ComposerContextRecordsContext>
    </RichComposerSkillsContext>
  );
}

/**
 * Insert pasted markdown at the selection, rebuilding inline tokens as chips
 * while keeping Markdown characters as text.
 *
 * Newlines always become paragraph splits — never trailing hard breaks, which
 * render no visible line — so pasted text lands exactly as typed.
 */
function insertMarkdownParagraphs(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options: {
    styling?: boolean;
    literalText?: boolean;
    literalLength?: number;
    isKnownModel?: IsKnownModel;
  },
  insertContent: (content: JSONContent[] | JSONContent) => void,
): void {
  const blocks = buildTiptapContent(value, skillLabelFor, options);
  if (blocks.length === 1 && blocks[0]?.type === "paragraph") {
    const inline = (blocks[0]?.content ?? []) as JSONContent[];
    if (inline.length === 0) return;
    insertContent(inline);
    return;
  }
  insertContent(blocks as JSONContent[]);
}

/** Native scrolling follows only real input; explicitly reveal programmatically placed carets. */
function scrollTiptapCaretIntoView(editor: TiptapEditor): void {
  editor.view.dispatch(editor.state.tr.scrollIntoView());
}

/** Scrolls only the editor's own box: a mounting composer must not move the timeline or page. */
function revealCaretInEditor(editor: TiptapEditor): void {
  const scroller = editor.view.dom;
  const caret = editor.view.coordsAtPos(editor.state.selection.head);
  const box = scroller.getBoundingClientRect();
  // Padding can be reserved for controls drawn over the box, such as mobile pending-answer actions.
  const style = getComputedStyle(scroller);
  const bottom = box.bottom - parseFloat(style.paddingBottom);
  const top = box.top + parseFloat(style.paddingTop);
  if (caret.bottom > bottom) scroller.scrollTop += caret.bottom - bottom;
  else if (caret.top < top) scroller.scrollTop -= top - caret.top;
}

function isTextNode(node: ChildNode | null): node is Text {
  return node?.nodeType === 3;
}

function caretLineRect(range: Range, edge: "start" | "end"): DOMRect | null {
  const collapsedRects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0);
  const collapsedRect = edge === "start" ? collapsedRects.at(-1) : collapsedRects[0];
  if (collapsedRect) return collapsedRect;

  const container = range.startContainer;
  const ownerDocument = container.ownerDocument ?? document;
  if (container.nodeType === 3) {
    const textNode = container as Text;
    if (textNode.data.length === 0) return null;
    const probeStart = Math.max(
      0,
      Math.min(
        edge === "start" ? range.startOffset : range.startOffset - 1,
        textNode.data.length - 1,
      ),
    );
    const probeRange = ownerDocument.createRange();
    probeRange.setStart(textNode, probeStart);
    probeRange.setEnd(textNode, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
    const boundingRect = probeRange.getBoundingClientRect();
    return boundingRect.height > 0 ? boundingRect : null;
  }

  if (!isElementOfAnyWindow(container)) return null;
  const neighbour =
    container.childNodes[Math.max(0, range.startOffset - 1)] ??
    container.childNodes[range.startOffset] ??
    null;
  if (isElementOfAnyWindow(neighbour)) {
    const neighbourRect = neighbour.getBoundingClientRect();
    if (neighbourRect.height > 0) return neighbourRect;
  } else if (isTextNode(neighbour) && neighbour.data.length > 0) {
    const isBeforeCaret = neighbour === container.childNodes[range.startOffset - 1];
    const probeStart = isBeforeCaret ? neighbour.data.length - 1 : 0;
    const probeRange = ownerDocument.createRange();
    probeRange.setStart(neighbour, probeStart);
    probeRange.setEnd(neighbour, probeStart + 1);
    const probeRect = Array.from(probeRange.getClientRects()).find((rect) => rect.height > 0);
    if (probeRect) return probeRect;
  }
  const containerRect = container.getBoundingClientRect();
  return containerRect.height > 0 ? containerRect : null;
}
