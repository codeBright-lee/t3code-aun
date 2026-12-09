import { useState, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import { T, useGT } from "gt-react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListRow } from "../../../components/ui/ListRow";
import { aunRoutes } from "./service";

export function AunNetworkEntry() {
  if (Platform.OS !== "android") return null;
  return <AndroidAunNetworkEntry />;
}

function AndroidAunNetworkEntry() {
  const gt = useGT();
  const state = useSyncExternalStore(aunRoutes.subscribe, aunRoutes.getSnapshot);
  const [busy, setBusy] = useState(false);

  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
        <T>Or use AUN</T>
      </Text>
      <Text className="px-4 text-sm leading-normal text-foreground-muted">
        <T>
          Scan the QR code in the host's AUN sharing settings. This phone uses its device AID, and
          each host approves it automatically.
        </T>
      </Text>
      <View className="overflow-hidden rounded-[26px] border-continuous bg-grouped-card">
        {state.routes.map(({ saved, error }) => (
          <View key={saved.routeId}>
            {saved.environmentId ? (
              <ListRow
                label={saved.enabled ? gt`Stop AUN sharing` : gt`Resume AUN sharing`}
                description={saved.hostAid}
                disabled={busy}
                onPress={() => {
                  setBusy(true);
                  void aunRoutes
                    .setEnvironmentEnabled(saved.environmentId!, !saved.enabled)
                    .catch((cause: unknown) => aunRoutes.reportError(cause, saved.routeId))
                    .finally(() => setBusy(false));
                }}
              />
            ) : (
              <ListRow
                label={gt`Reset AUN setup`}
                description={saved.hostAid}
                disabled={busy}
                onPress={() => {
                  setBusy(true);
                  void aunRoutes
                    .resetUnpaired(undefined, saved.routeId)
                    .catch((cause: unknown) => aunRoutes.reportError(cause, saved.routeId))
                    .finally(() => setBusy(false));
                }}
              />
            )}
            {error ? (
              <Text
                accessibilityLiveRegion="polite"
                className="px-4 pb-3 text-sm text-danger-foreground"
              >
                {error === "AUN_GATEWAY_DISCONNECTED" ||
                error === "AUN_UNKNOWN_COMMAND" ||
                error === "AUN_REQUEST_QUEUE_FULL"
                  ? gt`Could not connect over AUN.`
                  : error}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
      {state.routes[0] ? (
        <Text selectable className="px-4 text-sm text-foreground-muted">
          {gt`Phone AID: ${{ aid: state.routes[0].saved.phoneAid }}`}
        </Text>
      ) : null}
      {state.error ? (
        <Text accessibilityLiveRegion="polite" className="px-4 text-sm text-danger-foreground">
          {state.error}
        </Text>
      ) : null}
    </View>
  );
}
