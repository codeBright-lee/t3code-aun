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
  const [error, setError] = useState<string | null>(null);

  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
        <T>Or use AUN</T>
      </Text>
      <Text className="px-4 text-sm leading-normal text-foreground-muted">
        <T>
          Scan the QR code in the host's AUN sharing settings. This phone creates its own AID and
          the host approves it automatically.
        </T>
      </Text>
      <View className="overflow-hidden rounded-[26px] border-continuous bg-grouped-card">
        {state.saved ? (
          <ListRow
            label={state.saved.enabled ? gt`Stop AUN sharing` : gt`Resume AUN sharing`}
            disabled={busy}
            onPress={() => {
              setError(null);
              setBusy(true);
              const action = state.saved?.enabled
                ? aunRoutes.disconnect()
                : aunRoutes.connect(state.saved!);
              void action
                .catch((cause: unknown) =>
                  setError(
                    cause instanceof Error ? cause.message : gt`Could not connect over AUN.`,
                  ),
                )
                .finally(() => setBusy(false));
            }}
          />
        ) : null}
        {state.saved && state.saved.environmentId === undefined ? (
          <ListRow
            label={gt`Reset AUN setup`}
            disabled={busy}
            onPress={() => {
              setBusy(true);
              void aunRoutes
                .resetUnpaired()
                .catch((cause: unknown) => aunRoutes.reportError(cause))
                .finally(() => setBusy(false));
            }}
          />
        ) : null}
      </View>
      <Text
        accessibilityLiveRegion="polite"
        className="px-4 text-sm leading-normal text-foreground-muted"
      >
        {busy || state.status === "starting"
          ? gt`Connecting to AUN…`
          : state.status === "ready"
            ? gt`AUN connected`
            : state.status === "error"
              ? gt`AUN unavailable`
              : state.saved
                ? gt`AUN disabled`
                : gt`AUN not configured`}
      </Text>
      {state.phoneAid || state.saved?.phoneAid ? (
        <Text
          selectable
          className="px-4 text-sm text-foreground-muted"
        >{gt`Phone AID: ${{ aid: state.phoneAid ?? state.saved?.phoneAid ?? "" }}`}</Text>
      ) : null}
      {error || state.error ? (
        <Text accessibilityLiveRegion="polite" className="px-4 text-sm text-danger-foreground">
          {error ?? state.error}
        </Text>
      ) : null}
    </View>
  );
}
