import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { readEnvironmentScope } from "../../state/session";
import { ORCHESTRATION_OPERATE_DENIED_MESSAGE } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
export function checkTaskPermission(environmentId: EnvironmentId): boolean {
  if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return true;
  void getMessages().then((m) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Action unavailable")),
        description: m(ORCHESTRATION_OPERATE_DENIED_MESSAGE),
      }),
    ),
  );
  return false;
}
