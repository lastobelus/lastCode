import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentThread } from "../../state/threads";
import { sidebarTagEditorThreadAtom } from "./sidebarThreadTagMenu";
import { TagPicker } from "./TagPicker";
import { useThreadTagMutation } from "./useThreadTagMutation";

export function SidebarThreadTagEditor() {
  const thread = useAtomValue(sidebarTagEditorThreadAtom);
  return thread ? (
    <ThreadTagDialog
      key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
      initialThread={thread}
    />
  ) : null;
}

function ThreadTagDialog({ initialThread }: { readonly initialThread: EnvironmentThreadShell }) {
  const gt = useGT();
  const ref = scopeThreadRef(initialThread.environmentId, initialThread.id);
  const thread = useQuietThreadShell(ref) ?? initialThread;
  const detail = useEnvironmentThread(ref.environmentId, ref.threadId);
  const canonical = Option.getOrNull(detail.data)?.thread;
  const tags = (canonical ? canonical.tags : thread.source.tags) ?? [];
  const projectId = canonical?.projectId ?? thread.projectId;
  const archived = (canonical ? canonical.archivedAt : thread.archivedAt) !== null;
  const { canEdit, saving, error, change } = useThreadTagMutation(ref);
  const disabled = !canEdit || saving || detail.status === "deleted";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) appAtomRegistry.set(sidebarTagEditorThreadAtom, null);
      }}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{gt("Thread tags")}</DialogTitle>
          <DialogDescription>{canonical?.title ?? thread.title}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {tags.length > 0 ? (
            <ul className="flex flex-wrap gap-1">
              {tags.map((tag) => (
                <li key={tag} className="flex min-w-0 items-center rounded-sm border pl-2">
                  <span className="truncate font-mono text-xs">{tag}</span>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Remove tag {tag}", { tag })}
                    disabled={disabled}
                    onClick={() => void change(tag, false)}
                  >
                    <XIcon />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <TagPicker
            environmentIds={[ref.environmentId]}
            projectId={projectId}
            archived={archived}
            selected={tags}
            allowCreate
            disabled={disabled}
            onSelect={(tag) => void change(tag, !tags.includes(tag))}
          />
          {error ? (
            <p role="alert" className="px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
