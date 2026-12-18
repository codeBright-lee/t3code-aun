import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import * as ExpoCrypto from "expo-crypto";
import { toBase64url } from "@exodus/bytes/base64.js";
import { getAunLoopbackModule } from "@t3tools/mobile-aun-loopback";

import { createAunFriends } from "./friends";
import { createAunNetwork } from "./network";
import { createAunRouteManager } from "./route-manager";
import { mobileAunClient } from "./sdk-bridge";
import { createPhoneIdentityStore } from "./identity";

export const aunFriends = createAunFriends();

const AUN_ROUTE_KEY = "t3code.aun-network-route.v1";

export const phoneIdentities = createPhoneIdentityStore({
  read: (owner) => SecureStore.getItemAsync(`t3.aun-phone.${owner}`),
  write: (owner, aid) =>
    SecureStore.setItemAsync(`t3.aun-phone.${owner}`, aid, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }),
  createId: () =>
    [...ExpoCrypto.getRandomBytes(6)].map((byte) => (byte % 36).toString(36)).join(""),
});

export const aunRoutes = createAunRouteManager({
  read: () =>
    Platform.OS === "android" ? SecureStore.getItemAsync(AUN_ROUTE_KEY) : Promise.resolve(null),
  write: (value) =>
    value === null
      ? SecureStore.deleteItemAsync(AUN_ROUTE_KEY)
      : SecureStore.setItemAsync(AUN_ROUTE_KEY, value),
  network: (routeId, phoneAid, prepare) => {
    if (Platform.OS !== "android") throw new Error("AUN sharing is available on Android");
    return createAunNetwork({
      native: getAunLoopbackModule(),
      client: mobileAunClient,
      routeId,
      prepare,
      friends: aunFriends,
      createId: () => toBase64url(ExpoCrypto.getRandomBytes(32)),
    });
  },
  createId: () => toBase64url(ExpoCrypto.getRandomBytes(24)),
});

mobileAunClient.subscribe((routeId) => {
  if (!routeId) {
    void aunRoutes.restore().catch((error: unknown) => aunRoutes.reportError(error));
    return;
  }
  const snapshot = mobileAunClient.getSnapshot(routeId);
  aunRoutes.sdkStateChanged(routeId, snapshot.status, snapshot.error);
});
