import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { readEnvironmentScope } from "../../state/session";
import { ORCHESTRATION_OPERATE_DENIED_MESSAGE } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { getMessages, msg } from "gt-react";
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
