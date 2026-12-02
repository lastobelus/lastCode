import { useGT } from "gt-react";
import { TagIcon } from "lucide-react";
import { useClientSetting } from "../../hooks/useSettings";

export function HoverTags({ tags }: { readonly tags: readonly string[] }) {
  const gt = useGT();
  const enabled = useClientSetting("lastcodeThreadTagsSidebarEnabled");
  if (!enabled) return null;
  return (
    <div className="flex min-w-0 items-start gap-2">
      <TagIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-muted-foreground" />
      <ul
        aria-label={gt("Tags")}
        className="flex min-w-0 flex-wrap gap-x-2.5 font-mono text-2xs leading-4 font-light text-muted-foreground"
      >
        {tags.map((tag) => (
          <li key={tag} className="min-w-0 wrap-anywhere">
            {tag}
          </li>
        ))}
      </ul>
    </div>
  );
}
