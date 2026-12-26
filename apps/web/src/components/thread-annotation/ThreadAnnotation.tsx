import {
  THREAD_ANNOTATION_MAX_BODY_CHARS,
  type ThreadAnnotation as ThreadAnnotationModel,
  type AnnotationHideTrigger,
} from "@t3tools/contracts/threadMetadata";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { ChevronDownIcon, EyeOffIcon } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { setMarkdownTaskChecked } from "../../markdownTaskList";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerBanner } from "../chat/ComposerBanner";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import {
  isThreadAnnotationHidden,
  threadAnnotationAuthoredBody,
} from "@t3tools/shared/threadAnnotation";
import { mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import {
  ThreadAnnotationHiddenLine,
  ThreadAnnotationHiddenSince,
  ThreadAnnotationHideSummary,
  ThreadAnnotationRevealLine,
  ThreadAnnotationRevealSummary,
} from "./ThreadAnnotationHideStatus";
import { ThreadAnnotationHideUntilField } from "./ThreadAnnotationHideUntilField";
import {
  annotationEditorEdit,
  annotationTriggerEdit,
  canSaveAnnotationEdit,
  storedHideUntilDraft,
  type AnnotationEdit,
  type HideUntilDraft,
} from "./threadAnnotationHideUntil.logic";

const pendingBodyChanges = new Set<string>();
const pendingBodyChangeListeners = new Map<string, Set<() => void>>();

function setBodyChangePending(threadKey: string, pending: boolean) {
  if (pending) pendingBodyChanges.add(threadKey);
  else pendingBodyChanges.delete(threadKey);
  pendingBodyChangeListeners.get(threadKey)?.forEach((listener) => listener());
}

function subscribeToBodyChange(threadKey: string | null, listener: () => void) {
  if (!threadKey) return () => undefined;
  const listeners = pendingBodyChangeListeners.get(threadKey) ?? new Set();
  listeners.add(listener);
  pendingBodyChangeListeners.set(threadKey, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) pendingBodyChangeListeners.delete(threadKey);
  };
}

export function useThreadAnnotationBodyPending(threadRef: ScopedThreadRef | null): boolean {
  const threadKey = threadRef ? scopedThreadKey(threadRef) : null;
  return useSyncExternalStore(
    (listener) => subscribeToBodyChange(threadKey, listener),
    () => (threadKey ? pendingBodyChanges.has(threadKey) : false),
    () => false,
  );
}

export async function runThreadAnnotationBodySave(
  threadRef: ScopedThreadRef,
  save: () => Promise<boolean>,
): Promise<boolean> {
  const threadKey = scopedThreadKey(threadRef);
  if (pendingBodyChanges.has(threadKey)) return false;
  setBodyChangePending(threadKey, true);
  try {
    return await save();
  } finally {
    setBodyChangePending(threadKey, false);
  }
}

type AnnotationEditorHideUntil = { threadRef: ScopedThreadRef; serverVersion: string | undefined };

type AnnotationEditorProps = {
  annotation: ThreadAnnotationModel | null;
  hideUntil?: AnnotationEditorHideUntil | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (edit: AnnotationEdit) => Promise<boolean>;
};

function annotationHideUntilDraft(annotation: ThreadAnnotationModel | null) {
  return storedHideUntilDraft(annotation?.hideUntil);
}

/** Snapshots the annotation each time the dialog opens; the textarea owns its own draft text. */
function useAnnotationEditorSnapshot(
  props: AnnotationEditorProps,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
) {
  const [original, setOriginal] = useState(props.annotation);
  const [draft, setDraft] = useState(() => annotationHideUntilDraft(props.annotation));
  const [hasBody, setHasBody] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [saving, setSaving] = useState(false);
  const wasOpenRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- snapshots the annotation and initializes the uncontrolled textarea when the dialog opens
  useEffect(() => {
    const justOpened = props.open && !wasOpenRef.current;
    wasOpenRef.current = props.open;
    if (!justOpened) return;
    const body = threadAnnotationAuthoredBody(props.annotation);
    if (textareaRef.current) textareaRef.current.value = body;
    setHasBody(body.trim().length > 0);
    setOriginal(props.annotation);
    setDraft(annotationHideUntilDraft(props.annotation));
    setNow(Date.now());
    setSaving(false);
  }, [props.annotation, props.open, textareaRef]);

  return { original, draft, setDraft, hasBody, setHasBody, now, saving, setSaving };
}

function annotationEditorDraftEdit(input: {
  original: ThreadAnnotationModel | null;
  body: string;
  draft: HideUntilDraft;
  hideUntil: AnnotationEditorHideUntil | undefined;
}) {
  return annotationEditorEdit({
    annotation: input.original,
    body: input.body,
    originalBody: threadAnnotationAuthoredBody(input.original),
    draft: input.draft,
    serverVersion: input.hideUntil?.serverVersion,
    supportsHideUntil: input.hideUntil !== undefined,
    now: Date.now(),
  });
}

/** An empty edit has nothing to send and counts as saved. */
async function saveAnnotationEditorEdit(
  edit: AnnotationEdit,
  onSave: AnnotationEditorProps["onSave"],
) {
  return Object.keys(edit).length === 0 || (await onSave(edit));
}

function useAnnotationEditorSession(props: AnnotationEditorProps) {
  // The textarea owns its draft so typing does not rerender the dialog on every keystroke.
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const snapshot = useAnnotationEditorSnapshot(props, textareaRef);
  const { original, draft, saving, setSaving } = snapshot;

  const submit = async () => {
    if (saving) return;
    const body = textareaRef.current?.value ?? "";
    const edit = annotationEditorDraftEdit({ original, body, draft, hideUntil: props.hideUntil });
    if (edit === undefined) return;
    setSaving(true);
    const saved = await saveAnnotationEditorEdit(edit, props.onSave);
    setSaving(false);
    if (saved) props.onOpenChange(false);
  };

  return { ...snapshot, textareaRef, submit };
}

/** What the editor offers to save for its snapshot and current drafts. */
function annotationEditorSaveState(input: {
  original: ThreadAnnotationModel | null;
  draft: HideUntilDraft;
  hasBody: boolean;
  hideUntil: AnnotationEditorHideUntil | undefined;
  now: number;
}) {
  const { original, draft, hasBody, hideUntil, now } = input;
  const triggerEdit = hideUntil
    ? annotationTriggerEdit(original?.hideUntil, draft, hideUntil.serverVersion, now)
    : null;
  return {
    triggerInvalid: triggerEdit === null,
    canSave: hideUntil ? canSaveAnnotationEdit(hasBody, original, triggerEdit) : hasBody,
    willHide: draft.kind !== "none" && (triggerEdit === null || Boolean(triggerEdit.hideUntil)),
    hideUntilField: original?.resolvedAt == null ? hideUntil : undefined,
  };
}

function AnnotationEditorDescription(props: {
  annotation: ThreadAnnotationModel | null;
  /** Present only when the destination supports hiding, so its reveal can be summarized. */
  threadRef: ScopedThreadRef | undefined;
}) {
  if (props.annotation?.hideUntil) {
    return <ThreadAnnotationHiddenSince at={props.annotation.hideUntil.hiddenAt} />;
  }
  if (props.annotation?.reveal && props.threadRef) {
    return (
      <ThreadAnnotationRevealSummary reveal={props.annotation.reveal} threadRef={props.threadRef} />
    );
  }
  return (
    <T>
      <Var>{"Markdown"}</Var> supports headings, lists, task lists, links, and tags.
    </T>
  );
}

function AnnotationEditorHeader(props: {
  editing: boolean;
  annotation: ThreadAnnotationModel | null;
  threadRef: ScopedThreadRef | undefined;
}) {
  const gt = useGT();
  return (
    <DialogHeader>
      <DialogTitle>{props.editing ? gt`Edit annotation` : gt`Annotate thread`}</DialogTitle>
      <DialogDescription>
        <AnnotationEditorDescription annotation={props.annotation} threadRef={props.threadRef} />
      </DialogDescription>
    </DialogHeader>
  );
}

function isSubmitShortcut(event: KeyboardEvent) {
  if (event.key !== "Enter") return false;
  return event.metaKey || event.ctrlKey;
}

function AnnotationEditorTextarea({
  textareaRef,
  ...props
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  defaultValue: string;
  disabled: boolean;
  /** The hide-until field shares the dialog, so the textarea is shorter. */
  hideUntilAvailable: boolean;
  hiding: boolean;
  onHasBodyChange: (hasBody: boolean) => void;
  onSubmit: () => void;
}) {
  const gt = useGT();
  return (
    <Textarea
      ref={textareaRef}
      defaultValue={props.defaultValue}
      aria-label={gt`Thread annotation`}
      autoFocus
      className={
        props.hideUntilAvailable
          ? "[&_[data-slot=textarea]]:h-32 [&_[data-slot=textarea]]:field-sizing-fixed [&_[data-slot=textarea]]:resize-none"
          : "[&_[data-slot=textarea]]:h-52 [&_[data-slot=textarea]]:field-sizing-fixed [&_[data-slot=textarea]]:resize-none"
      }
      disabled={props.disabled}
      maxLength={THREAD_ANNOTATION_MAX_BODY_CHARS}
      placeholder={
        props.hideUntilAvailable && props.hiding
          ? gt`Optional when hiding: why come back to it?`
          : "# Follow up\n\n- [ ] Next step\n- #tag"
      }
      variant="code"
      onChange={(event) => props.onHasBodyChange(event.target.value.trim().length > 0)}
      onKeyDown={(event) => {
        if (!isSubmitShortcut(event)) return;
        event.preventDefault();
        props.onSubmit();
      }}
    />
  );
}

function AnnotationEditorSubmitLabel(props: {
  editing: boolean;
  saving: boolean;
  willHide: boolean;
}) {
  const gt = useGT();
  if (props.saving) return gt`Saving…`;
  if (props.willHide) {
    return (
      <>
        <EyeOffIcon aria-hidden className="size-4" />
        <T>Hide thread</T>
      </>
    );
  }
  return props.editing ? gt({ context: "save the annotation" })`Save` : gt`Add annotation`;
}

function AnnotationEditorFooter(props: {
  formId: string;
  editing: boolean;
  canSave: boolean;
  saving: boolean;
  willHide: boolean;
  onCancel: () => void;
}) {
  return (
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={props.onCancel}>
        <T>Cancel</T>
      </Button>
      <Button disabled={!props.canSave || props.saving} form={props.formId} type="submit">
        <AnnotationEditorSubmitLabel
          editing={props.editing}
          saving={props.saving}
          willHide={props.willHide}
        />
      </Button>
    </DialogFooter>
  );
}

export function ThreadAnnotationEditorDialog(props: AnnotationEditorProps) {
  const formId = useId();
  const { original, draft, setDraft, hasBody, setHasBody, now, saving, textareaRef, submit } =
    useAnnotationEditorSession(props);
  const { hideUntil } = props;
  const saveState = annotationEditorSaveState({ original, draft, hasBody, hideUntil, now });
  const { hideUntilField } = saveState;
  const editing = props.annotation !== null;

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl">
        <AnnotationEditorHeader
          annotation={original}
          editing={editing}
          threadRef={hideUntil?.threadRef}
        />
        <DialogPanel scrollFade={false}>
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <AnnotationEditorTextarea
              defaultValue={threadAnnotationAuthoredBody(original)}
              disabled={saving}
              hideUntilAvailable={hideUntilField !== undefined}
              hiding={draft.kind !== "none"}
              textareaRef={textareaRef}
              onHasBodyChange={setHasBody}
              onSubmit={() => void submit()}
            />
            {hideUntilField ? (
              <ThreadAnnotationHideUntilField
                disabled={saving}
                draft={draft}
                invalid={saveState.triggerInvalid}
                now={now}
                serverVersion={hideUntilField.serverVersion}
                threadRef={hideUntilField.threadRef}
                onChange={setDraft}
              />
            ) : null}
          </form>
        </DialogPanel>
        <AnnotationEditorFooter
          canSave={saveState.canSave}
          editing={editing}
          formId={formId}
          saving={saving}
          willHide={saveState.willHide}
          onCancel={() => props.onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}

function ThreadAnnotationTimestamp({ annotation }: { annotation: ThreadAnnotationModel }) {
  const resolve = useMessages();
  const timestamp = annotation.resolvedAt ?? annotation.updatedAt;
  const time = formatRelativeTimeLabel(timestamp, resolve);
  return (
    <span className="text-2xs text-warning-foreground">
      {annotation.resolvedAt
        ? resolve(msg`Resolved ${{ time }}`)
        : resolve(msg`Edited ${{ time }}`)}
    </span>
  );
}

function visibleHideTrigger(annotation: ThreadAnnotationModel) {
  return isThreadAnnotationHidden(annotation) ? annotation.hideUntil : undefined;
}

function AnnotationMarkdownBody(props: {
  annotation: ThreadAnnotationModel;
  body: string;
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  compact: boolean | undefined;
  /** A hide or reveal line sits above the body. */
  belowStatusLine: boolean;
  showTimestamp: boolean | undefined;
  onBodyChange: ((body: string) => Promise<boolean>) | undefined;
}) {
  const bodyChangePending = useThreadAnnotationBodyPending(props.threadRef);
  const { body, onBodyChange } = props;
  const onTaskListChange = onBodyChange
    ? ({ markerOffset, checked }: { markerOffset: number; checked: boolean }) => {
        const nextBody = setMarkdownTaskChecked(body, markerOffset, checked);
        if (nextBody === body) return;
        void onBodyChange(nextBody);
      }
    : undefined;

  return (
    <>
      <ChatMarkdown
        className={cn(
          props.compact ? "thread-annotation-compact" : "text-sm text-warning-foreground",
          props.belowStatusLine && "mt-2",
        )}
        cwd={props.cwd}
        onTaskListChange={onTaskListChange}
        parseRawHtml={false}
        taskListDisabled={bodyChangePending}
        text={body}
        threadRef={props.threadRef}
      />
      {props.showTimestamp !== false ? (
        <ThreadAnnotationTimestamp annotation={props.annotation} />
      ) : null}
    </>
  );
}

export function ThreadAnnotationBody(props: {
  annotation: ThreadAnnotationModel;
  threadRef: ScopedThreadRef;
  cwd?: string | undefined;
  className?: string;
  compact?: boolean;
  showTimestamp?: boolean;
  onBodyChange?: ((body: string) => Promise<boolean>) | undefined;
}) {
  const body = threadAnnotationAuthoredBody(props.annotation);
  const trigger = visibleHideTrigger(props.annotation);
  const reveal = props.annotation.resolvedAt === null ? props.annotation.reveal : undefined;

  return (
    <div className={props.className}>
      {trigger ? (
        <ThreadAnnotationHiddenLine trigger={trigger} threadRef={props.threadRef} />
      ) : null}
      {reveal ? <ThreadAnnotationRevealLine reveal={reveal} threadRef={props.threadRef} /> : null}
      {body !== "" ? (
        <AnnotationMarkdownBody
          annotation={props.annotation}
          belowStatusLine={Boolean(trigger || reveal)}
          body={body}
          compact={props.compact}
          cwd={props.cwd}
          onBodyChange={props.onBodyChange}
          showTimestamp={props.showTimestamp}
          threadRef={props.threadRef}
        />
      ) : null}
    </div>
  );
}

type ThreadAnnotationBannerProps = {
  annotation: ThreadAnnotationModel;
  threadRef: ScopedThreadRef;
  cwd?: string | undefined;
  expanded: boolean;
  onBodyChange?: ((body: string) => Promise<boolean>) | undefined;
};

function annotationBodySummary(annotation: ThreadAnnotationModel) {
  return threadAnnotationAuthoredBody(annotation)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^#{1,6}\s+/, "");
}

function bannerTitle(
  trigger: AnnotationHideTrigger | undefined,
  expanded: boolean,
  resolve: MessageResolver,
) {
  if (!trigger) return resolve(msg("NOTE:"));
  const autoValidates = trigger.kind === "checkpoints" && trigger.validateOnReveal === true;
  return !expanded && autoValidates
    ? resolve(msg("HIDDEN (AUTO-VALIDATION ON):"))
    : resolve(msg("HIDDEN:"));
}

function hiddenBannerDescription(
  props: ThreadAnnotationBannerProps,
  trigger: AnnotationHideTrigger,
) {
  const bodySummary = annotationBodySummary(props.annotation);
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="min-w-0 truncate text-foreground/80">
        <ThreadAnnotationHideSummary trigger={trigger} threadRef={props.threadRef} />
      </span>
      {bodySummary ? (
        <>
          <ComposerBanner.Separator />
          <span className="min-w-0 truncate text-foreground/60">{bodySummary}</span>
        </>
      ) : null}
    </span>
  );
}

function noteBannerDescription(props: ThreadAnnotationBannerProps, resolve: MessageResolver) {
  if (props.expanded) return <ThreadAnnotationTimestamp annotation={props.annotation} />;
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="min-w-0 truncate text-foreground/80">
        {annotationBodySummary(props.annotation) ?? resolve(msg("Annotation"))}
      </span>
      <ComposerBanner.Separator />
      <span className="shrink-0">
        <ThreadAnnotationTimestamp annotation={props.annotation} />
      </span>
    </span>
  );
}

function bannerDescription(
  props: ThreadAnnotationBannerProps,
  trigger: AnnotationHideTrigger | undefined,
  resolve: MessageResolver,
) {
  const reveal = props.annotation.reveal;
  const hasStatusLine = Boolean(trigger || reveal);
  // The expanded body already carries the hide or reveal line.
  if (props.expanded && hasStatusLine) return undefined;
  if (trigger) return hiddenBannerDescription(props, trigger);
  if (reveal) {
    return (
      <span className="min-w-0 truncate text-foreground/80">
        <ThreadAnnotationRevealSummary reveal={reveal} threadRef={props.threadRef} />
      </span>
    );
  }
  return noteBannerDescription(props, resolve);
}

export function threadAnnotationBannerPresentation(
  props: ThreadAnnotationBannerProps,
  resolve: MessageResolver = mSource,
): Pick<ComposerBannerStackItem, "title" | "description" | "children"> {
  const trigger = visibleHideTrigger(props.annotation);
  return {
    title: bannerTitle(trigger, props.expanded, resolve),
    description: bannerDescription(props, trigger, resolve),
    children: props.expanded ? (
      <ComposerBanner.Body className="pe-1 pb-1">
        <ComposerBanner.Scroll className="max-h-48">
          <ThreadAnnotationBody
            annotation={props.annotation}
            cwd={props.cwd}
            onBodyChange={props.onBodyChange}
            showTimestamp={false}
            threadRef={props.threadRef}
          />
        </ComposerBanner.Scroll>
      </ComposerBanner.Body>
    ) : undefined,
  };
}

const ANNOTATION_ACTION_LINK_CLASS =
  "font-medium text-warning-foreground underline-offset-2 hover:underline disabled:opacity-50";

function AnnotationResolveToggle(props: {
  annotation: ThreadAnnotationModel;
  pending: boolean | undefined;
  reopenBlocked: boolean;
  reopenBlockedReasonId: string;
  onResolve: () => void;
  onReopen: () => void;
}) {
  const gt = useGT();
  const resolved = Boolean(props.annotation.resolvedAt);
  return (
    <button
      aria-describedby={props.reopenBlocked ? props.reopenBlockedReasonId : undefined}
      className={`${ANNOTATION_ACTION_LINK_CLASS} disabled:hover:no-underline`}
      disabled={props.pending || props.reopenBlocked}
      type="button"
      onClick={resolved ? props.onReopen : props.onResolve}
    >
      {resolved
        ? gt({ context: "reopen the annotation" })`Reopen`
        : gt({ context: "resolve the annotation" })`Resolve`}
    </button>
  );
}

function AnnotationExpandToggle(props: {
  expanded: boolean | undefined;
  pending: boolean | undefined;
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      aria-expanded={props.expanded === true}
      aria-label={props.expanded ? gt`Collapse annotation` : gt`Expand annotation`}
      disabled={props.pending}
      size="icon-xs"
      type="button"
      variant="ghost-warning"
      onClick={props.onToggle}
    >
      <ChevronDownIcon className={props.expanded ? "size-3.5" : "size-3.5 -rotate-90"} />
    </Button>
  );
}

export function ThreadAnnotationActions(props: {
  annotation: ThreadAnnotationModel;
  onEdit: () => void;
  onResolve: () => void;
  onReopen: () => void;
  onShowNow?: (() => void) | undefined;
  pending?: boolean | undefined;
  /** A different note is active, so a resolved note cannot reopen. Never affects Resolve. */
  reopenBlocked?: boolean | undefined;
  expanded?: boolean | undefined;
  onToggleExpanded?: (() => void) | undefined;
  trailing?: ReactNode;
}) {
  const reopenBlockedReasonId = useId();
  const reopenBlocked = props.reopenBlocked === true && Boolean(props.annotation.resolvedAt);
  return (
    <>
      <div className="flex items-center gap-3 text-xs">
        <button
          className={ANNOTATION_ACTION_LINK_CLASS}
          disabled={props.pending}
          type="button"
          onClick={props.onEdit}
        >
          <T>Edit</T>
        </button>
        {props.onShowNow && isThreadAnnotationHidden(props.annotation) ? (
          <button
            className={ANNOTATION_ACTION_LINK_CLASS}
            disabled={props.pending}
            type="button"
            onClick={props.onShowNow}
          >
            <T>Show now</T>
          </button>
        ) : null}
        <AnnotationResolveToggle
          annotation={props.annotation}
          pending={props.pending}
          reopenBlocked={reopenBlocked}
          reopenBlockedReasonId={reopenBlockedReasonId}
          onReopen={props.onReopen}
          onResolve={props.onResolve}
        />
        {props.onToggleExpanded ? (
          <AnnotationExpandToggle
            expanded={props.expanded}
            pending={props.pending}
            onToggle={props.onToggleExpanded}
          />
        ) : null}
        {props.trailing}
      </div>
      {reopenBlocked ? (
        <p className="mt-1.5 text-2xs text-warning-foreground" id={reopenBlockedReasonId}>
          <T>Resolve the current annotation to reopen this one, or copy what you need into it.</T>
        </p>
      ) : null}
    </>
  );
}

function isActivationKey(key: string) {
  return key === "Enter" || key === " ";
}

function keyboardFocusOnElementItself(event: FocusEvent<HTMLElement>) {
  if (event.target !== event.currentTarget) return false;
  return event.target.matches(":focus-visible");
}

/** Adds native hover handling to a navigation row that already owns keyboard activation. */
export function ThreadAnnotationNavigationTrigger({
  annotationActive = true,
  ...props
}: ComponentProps<typeof PopoverTrigger> & { annotationActive?: boolean }) {
  const cardId = annotationActive ? props.id : undefined;
  return (
    <PopoverTrigger
      {...props}
      delay={0}
      nativeButton={false}
      openOnHover={annotationActive}
      aria-haspopup={undefined}
      aria-expanded={undefined}
      aria-controls={undefined}
      onFocusCapture={(event) => {
        props.onFocusCapture?.(event);
        // Only keyboard focus on the row opens its card; nested controls retain their trigger.
        if (cardId && keyboardFocusOnElementItself(event)) props.handle?.open(cardId);
      }}
      onKeyDown={(event) => {
        props.onKeyDown?.(event);
        if (isActivationKey(event.key)) event.preventBaseUIHandler();
      }}
      onKeyUp={(event) => {
        props.onKeyUp?.(event);
        if (isActivationKey(event.key)) event.preventBaseUIHandler();
      }}
    />
  );
}

type HoverCardOpenChangeDetails = PopoverPrimitive.Root.ChangeEventDetails;

function keyboardFocusWithinHoverCard(popup: HTMLElement | null, navigationTriggerId: string) {
  const activeElement = document.activeElement;
  if (!activeElement || activeElement === popup) return false;
  if (!activeElement.matches(":focus-visible")) return false;
  const navigationTrigger = document.getElementById(navigationTriggerId);
  return Boolean(popup?.contains(activeElement) || navigationTrigger?.contains(activeElement));
}

function cancelsHoverCardOpenChange(
  open: boolean,
  details: HoverCardOpenChangeDetails,
  popup: HTMLElement | null,
  navigationTriggerId: string,
) {
  // The detached trigger is the navigation row. Clicking it must not pin the hover card.
  if (details.reason === "trigger-press") return details.trigger?.id === navigationTriggerId;
  if (open || details.reason !== "trigger-hover") return false;
  return keyboardFocusWithinHoverCard(popup, navigationTriggerId);
}

function keyboardFocusEnteredDescendant(event: FocusEvent<HTMLElement>) {
  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return false;
  if (event.target === event.currentTarget) return false;
  return event.target.matches(":focus-visible");
}

function focusLeftHoverCard(event: FocusEvent<HTMLElement>, navigationTriggerId: string) {
  const nextFocus = event.relatedTarget as Node | null;
  const navigationTrigger = document.getElementById(navigationTriggerId);
  // Base UI's hidden focus guards finish tab navigation and dismissal themselves.
  if (nextFocus instanceof Element && nextFocus.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (event.currentTarget.contains(nextFocus) || navigationTrigger?.contains(nextFocus)) {
    return false;
  }
  // A focused card remains visible only while its row or popup is still hovered.
  return !(event.currentTarget.matches(":hover") || navigationTrigger?.matches(":hover"));
}

function useAnnotationHoverCard(
  handle: ReturnType<typeof PopoverCreateHandle>,
  navigationTriggerId: string,
) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const openedByHover = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the detached popover handle and its imperative mounted content when the annotation row unmounts
  useEffect(() => {
    // The detached row outlives annotations removed or resolved by another client.
    const actions = actionsRef.current;
    return () => {
      handle.close();
      actions?.unmount();
    };
  }, [handle]);
  return {
    popupRef,
    actionsRef,
    onOpenChange: (open: boolean, details: HoverCardOpenChangeDetails) => {
      if (cancelsHoverCardOpenChange(open, details, popupRef.current, navigationTriggerId)) {
        details.cancel();
      }
      if (!details.isCanceled) openedByHover.current = open && details.reason === "trigger-hover";
    },
    onFocusCapture: (event: FocusEvent<HTMLDivElement>) => {
      // Keyboard interaction needs the popover's focus-out/Escape handling, unlike hover.
      if (openedByHover.current && keyboardFocusEnteredDescendant(event)) {
        handle.open(navigationTriggerId);
      }
    },
    onBlurCapture: (event: FocusEvent<HTMLDivElement>) => {
      if (focusLeftHoverCard(event, navigationTriggerId)) handle.close();
    },
  };
}

export function ThreadAnnotationHoverPopover(props: {
  annotation: ThreadAnnotationModel;
  threadRef: ScopedThreadRef;
  cwd?: string | undefined;
  handle: ReturnType<typeof PopoverCreateHandle>;
  navigationTriggerId: string;
  threadDetails: ReactNode;
  trailingContent?: ReactNode;
  readOnly?: boolean;
  onEdit: () => void;
  onResolve: () => void;
  onShowNow?: (() => void) | undefined;
  onBodyChange: (body: string) => Promise<boolean>;
}) {
  const bodyChangePending = useThreadAnnotationBodyPending(props.threadRef);
  const { popupRef, actionsRef, onOpenChange, onFocusCapture, onBlurCapture } =
    useAnnotationHoverCard(props.handle, props.navigationTriggerId);
  return (
    <Popover actionsRef={actionsRef} handle={props.handle} onOpenChange={onOpenChange}>
      <PopoverPopup
        ref={popupRef}
        align="start"
        animated={false}
        className="max-w-80 text-left whitespace-normal before:hidden"
        elevated
        finalFocus={false}
        initialFocus={false}
        side="right"
        tooltipStyle
        padding="none"
        onFocusCapture={onFocusCapture}
        onBlurCapture={onBlurCapture}
      >
        <div className="flex min-h-0 min-w-0 w-80 max-h-(--available-height) max-w-80 flex-col">
          <div className="flex min-h-0 flex-col">{props.threadDetails}</div>
          <div className="flex min-h-0 max-h-[calc(var(--available-height)/3)] flex-col border-t border-border/70 bg-warning/10 p-(--floating-content-inset) text-warning-foreground">
            <ThreadAnnotationBody
              annotation={props.annotation}
              className="min-h-0 max-h-64 overflow-y-auto overscroll-contain"
              compact
              cwd={props.cwd}
              onBodyChange={props.readOnly ? undefined : props.onBodyChange}
              threadRef={props.threadRef}
            />
            {!props.readOnly ? (
              <div className="mt-2 shrink-0">
                <ThreadAnnotationActions
                  annotation={props.annotation}
                  onEdit={() => {
                    props.handle.close();
                    props.onEdit();
                  }}
                  onReopen={() => undefined}
                  onResolve={() => {
                    props.handle.close();
                    props.onResolve();
                  }}
                  onShowNow={props.onShowNow}
                  pending={bodyChangePending}
                />
              </div>
            ) : null}
          </div>
          {props.trailingContent}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
