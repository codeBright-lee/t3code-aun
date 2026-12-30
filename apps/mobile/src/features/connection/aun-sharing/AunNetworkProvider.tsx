import { useEffect, type ReactNode } from "react";
import { AppState, Platform } from "react-native";

import { AunSdkHost } from "./AunSdkHost";
import { aunFriends, aunRoutes } from "./service";

export function AunNetworkProvider({ children }: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 挂载和返回前台时恢复 AUN 路由，避免 Android 回收连接后一直离线
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const restore = () => {
      void aunRoutes
        .restore()
        .then(() => aunFriends.syncAll())
        .catch((error: unknown) => aunRoutes.reportError(error));
    };
    restore();
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && previous !== "active") restore();
      previous = state;
    });
    return () => subscription.remove();
  }, []);

  return (
    <>
      {Platform.OS === "android" ? <AunSdkHost /> : null}
      {children}
    </>
  );
}
