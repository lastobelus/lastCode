import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import { AppState } from "react-native";

import { uuidv4 } from "../lib/uuid";
import * as MobileStorage from "../persistence/mobile-storage";
import { onMobileOwnerInteraction } from "./owner-interaction";

export const appState: BackgroundActivity.AppStateSource = {
  current: () => AppState.currentState,
  onChange: (listener) => {
    const subscription = AppState.addEventListener("change", listener);
    return () => subscription.remove();
  },
};

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: "mobile",
  clientId: MobileStorage.MobileStorage.pipe(
    Effect.flatMap((storage) => storage.loadOrCreateAgentAwarenessDeviceId),
    Effect.map((deviceId) => `mobile-${deviceId}`),
    Effect.orElseSucceed(() => "ephemeral-mobile-client"),
  ),
  instanceId: uuidv4(),
  onInteraction: onMobileOwnerInteraction,
  appState,
});

export const layerObserver = activity.layerObserver;
export const layerReporter = activity.layerReporter;
