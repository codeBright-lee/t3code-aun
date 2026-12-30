import { useEffect, useState, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { T, useGT } from "gt-react-native";
import { isAunFriendHistory, isAunFriendPending } from "@t3tools/contracts";
import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { RowPressable } from "../../../components/ui/RowPressable";
import { Sheet } from "../../../components/ui/Sheet";
import { aunFriends } from "./service";

export function AunFriendNotifications(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const routes = useSyncExternalStore(aunFriends.subscribe, aunFriends.getSnapshot);
  const requests = routes
    .flatMap((route) => route.requests.map((request) => ({ route, request })))
    .sort(
      (a, b) =>
        Number(!isAunFriendPending(a.request)) - Number(!isAunFriendPending(b.request)) ||
        b.request.createdAt - a.request.createdAt,
    );
  const insets = useSafeAreaInsets();
  const [expandedKey, setExpandedKey] = useState<string>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 打开申请列表时读取桌面最新状态，避免等待下一次定时同步。
  useEffect(() => {
    void aunFriends.syncAll();
  }, []);
  return (
    <Sheet title={gt`好友与申请`} onClose={props.onClose}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        {requests.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>No friend requests.</T>
          </Text>
        ) : null}
        {requests.length > 0 ? (
          <ListSection>
            {requests.map(({ route, request }, index) => {
              const key = `${route.routeId}:${request.aid}:${request.requestId}`;
              const expanded = expandedKey === key;
              const resolved = isAunFriendHistory(request);
              const unconfirmed =
                route.unconfirmed?.aid === request.aid &&
                route.unconfirmed.requestId === request.requestId &&
                route.unconfirmed.revision === request.revision;
              const status =
                request.state === "approved"
                  ? gt`Approved`
                  : request.state === "rejected"
                    ? gt`Rejected`
                    : request.state === "expired"
                      ? gt`Expired`
                      : request.state === "invalidated"
                        ? gt`Invalidated`
                        : request.state === "processing"
                          ? gt`Working…`
                          : gt`Pending`;
              const description = gt`目标 Agent：${{ aid: request.label }}`;
              return (
                <View key={key} className={index > 0 ? "border-t border-separator" : undefined}>
                  <RowPressable
                    accessibilityRole="button"
                    accessibilityLabel={`${request.peerAid}, ${description}, ${status}`}
                    accessibilityState={{ expanded }}
                    onPress={() => setExpandedKey(expanded ? undefined : key)}
                  >
                    <ListRowLayout
                      icon="person.badge.plus"
                      label={request.peerAid}
                      description={description}
                      detail={status}
                      accessory={
                        <SymbolView
                          name={expanded ? "chevron.up" : "chevron.down"}
                          size={16}
                          tintColorClassName="accent-chevron"
                        />
                      }
                    />
                  </RowPressable>
                  {expanded ? (
                    <View className="gap-2 px-4 pb-4">
                      {request.label !== request.aid ? (
                        <Text selectable>{gt`目标 Agent：${{ aid: request.aid }}`}</Text>
                      ) : null}
                      <Text selectable className="text-foreground-muted">
                        {route.hostAid}
                      </Text>
                      <Text
                        selectable
                        className="text-foreground-muted"
                      >{gt`Owner：${{ aid: request.ownerAid }}`}</Text>
                      {request.introduction ? <Text selectable>{request.introduction}</Text> : null}
                      {request.state === "processing" ? (
                        <Text className="text-foreground-muted">
                          <T>原决定仍在处理中，可重试相同决定；不会重复添加好友。</T>
                        </Text>
                      ) : null}
                      {!resolved ? (
                        <View className="flex-row flex-wrap gap-2">
                          <Button
                            label={gt`同意`}
                            tone="primary"
                            disabled={route.pending}
                            onPress={() =>
                              void aunFriends.decide(route.routeId, request, "approve")
                            }
                          />
                          <Button
                            label={gt`拒绝`}
                            disabled={route.pending}
                            onPress={() => void aunFriends.decide(route.routeId, request, "reject")}
                          />
                        </View>
                      ) : null}
                      {!resolved && unconfirmed ? (
                        <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
                          <T>上次操作尚未确认，请核对申请后重试。</T>
                        </Text>
                      ) : null}
                      {!resolved && route.pending ? (
                        <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
                          <T>等待桌面确认…</T>
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ListSection>
        ) : null}
        {routes.some((route) => route.error) ? (
          <Text className="text-sm text-foreground-muted">
            <T>Some desktops could not sync. Retrying automatically.</T>
          </Text>
        ) : null}
        <Text className="text-sm text-foreground-muted">
          <T>仅通过已连接的 AUN 共享处理。断线后保留桌面申请，重连后继续显示。</T>
        </Text>
      </ScrollView>
    </Sheet>
  );
}
