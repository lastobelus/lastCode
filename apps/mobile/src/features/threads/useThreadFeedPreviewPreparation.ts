import type { PreviewHostingLeaseSummary } from "@t3tools/contracts/previewHosting";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { previewEnvironment } from "../../state/preview";
import {
  useCreateManagedPreviewResourceUrl,
  useOpenManagedBrowserPreview,
  useRenewPreviewDocumentUrl,
} from "../browser/useOpenManagedBrowserPreview";
import { usePreparedConnection, useConfiguredPreviewEnvironmentUrl } from "../../state/session";
import { prepareThenOpenThreadFeedUrl } from "../../lib/prepareThreadFeedPreview";
import * as Option from "effect/Option";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadFeedPreviewPreparation(props: ScopedThreadRef) {
  const listHostedPreviews = useAtomCommand(previewEnvironment.hostingList, {
    reportFailure: false,
  });
  const recoverHostedPreviewLease = useAtomCommand(previewEnvironment.hostingRecover, {
    reportFailure: false,
  });
  const openManagedBrowser = useOpenManagedBrowserPreview({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const createResourceUrl = useCreateManagedPreviewResourceUrl({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const renewDocumentUrl = useRenewPreviewDocumentUrl({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const preparedConnection = usePreparedConnection(props.environmentId);
  const hasPreparedConnection = Option.isSome(preparedConnection);
  const environmentUrl = Option.isSome(preparedConnection)
    ? preparedConnection.value.httpBaseUrl
    : "";
  const knownEnvironmentUrl = useConfiguredPreviewEnvironmentUrl(
    props.environmentId,
    Option.getOrNull(preparedConnection),
  );
  const previewPreparationInput = (
    url: string,
    purpose: "navigation" | "resource" = "navigation",
  ) => {
    if (!hasPreparedConnection) return null;
    return {
      threadRef: {
        environmentId: props.environmentId,
        threadId: props.threadId,
      },
      url,
      purpose,
      createResourceUrl,
      renewDocumentUrl,
      environmentUrl,
      knownEnvironmentUrls: knownEnvironmentUrl === null ? [] : [knownEnvironmentUrl],
      list: async () => {
        const result = await listHostedPreviews({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      },
      recover: async (
        lease: PreviewHostingLeaseSummary,
        options: { readonly bootstrap: boolean },
      ) => {
        const result = await recoverHostedPreviewLease({
          environmentId: props.environmentId,
          input: {
            threadId: props.threadId,
            leaseId: lease.leaseId,
            url: lease.url,
            bootstrap: options.bootstrap,
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      },
    };
  };
  const prepareMarkdownMediaUrl = (url: string) => {
    const input = previewPreparationInput(url);
    return input
      ? prepareThenOpenThreadFeedUrl(
          { ...input, purpose: "resource" },
          (preparedUrl) => preparedUrl,
        )
      : Promise.resolve(url);
  };
  return {
    environmentUrl,
    hasPreparedConnection,
    knownEnvironmentUrl,
    previewPreparationInput,
    prepareMarkdownMediaUrl,
    openManagedBrowser,
  };
}
