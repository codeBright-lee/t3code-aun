import { useEffect, type ReactNode } from "react";
import { Platform } from "react-native";

import { AunSdkHost } from "./AunSdkHost";
import { aunRoutes } from "./service";

export function AunNetworkProvider({ children }: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the AUN client independently; profile reads only wait for native port ownership
  useEffect(() => {
    if (Platform.OS !== "android") return;
    void aunRoutes.restore().catch((error: unknown) => aunRoutes.reportError(error));
  }, []);

  return (
    <>
      {Platform.OS === "android" ? <AunSdkHost /> : null}
      {children}
    </>
  );
}
