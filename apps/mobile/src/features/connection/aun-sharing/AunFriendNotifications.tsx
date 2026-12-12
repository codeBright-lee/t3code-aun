import { useState, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { T, useGT } from "gt-react-native";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Sheet } from "../../../components/ui/Sheet";
import { aunFriends } from "./service";

export function AunFriendNotifications() {
  const gt = useGT();
  const routes = useSyncExternalStore(aunFriends.subscribe, aunFriends.getSnapshot);
  const [open, setOpen] = useState(false);
  const insets = useSafeAreaInsets();
  const count = routes.reduce((sum, route) => sum + route.requests.length, 0);
  if (routes.length === 0 && !open) return null;
  return (
    <>
      {routes.length > 0 ? (
        <View
          pointerEvents="box-none"
          className="absolute right-4"
          style={{ bottom: insets.bottom + 72 }}
        >
          <Button
            label={gt`好友申请（${{ count }}）`}
            tone="primary"
            onPress={() => setOpen(true)}
          />
        </View>
      ) : null}
      {open ? (
        <Sheet title={gt`好友与申请`} onClose={() => setOpen(false)}>
          <ScrollView
            className="flex-1 bg-sheet-solid"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-4 p-5"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
          >
            <Text className="text-sm text-foreground-muted">
              <T>仅通过已连接的 AUN 共享处理。断线后保留桌面申请，重连后继续显示。</T>
            </Text>
            {count === 0 ? (
              <Text>
                <T>暂无待处理的好友申请。</T>
              </Text>
            ) : null}
            {routes.map((route) => (
              <View key={route.routeId} className="gap-3">
                <Text className="font-t3-medium">{route.hostAid}</Text>
                {route.error ? (
                  <Text className="text-danger-foreground">
                    <T>桌面尚未确认结果，请刷新后核对；不会显示为已同意。</T>
                  </Text>
                ) : null}
                {route.notice === "approved" ? (
                  <Text>
                    <T>桌面已确认同意。</T>
                  </Text>
                ) : null}
                {route.notice === "rejected" ? (
                  <Text>
                    <T>桌面已确认拒绝。</T>
                  </Text>
                ) : null}
                {route.notice === "processing" ? (
                  <Text>
                    <T>桌面仍在处理，请刷新核对最终结果。</T>
                  </Text>
                ) : null}
                {route.notice === "error" && !route.error ? (
                  <Text>
                    <T>上次操作尚未确认，请核对申请后重试。</T>
                  </Text>
                ) : null}
                {route.requests.map((request) => (
                  <View
                    key={`${request.aid}:${request.requestId}`}
                    className="gap-3 rounded-2xl bg-grouped-card p-4"
                  >
                    <Text className="font-t3-medium">{request.label}</Text>
                    <Text selectable>{gt`目标 Agent：${{ aid: request.aid }}`}</Text>
                    <Text selectable>{gt`申请人：${{ aid: request.peerAid }}`}</Text>
                    <Text
                      selectable
                      className="text-foreground-muted"
                    >{gt`Owner：${{ aid: request.ownerAid }}`}</Text>
                    {request.state === "processing" ? (
                      <Text>
                        <T>原决定仍在处理中，可重试相同决定；不会重复添加好友。</T>
                      </Text>
                    ) : null}
                    {request.introduction ? <Text>{request.introduction}</Text> : null}
                    <View className="flex-row gap-3">
                      <Button
                        label={gt`同意`}
                        tone="primary"
                        disabled={
                          route.pending ||
                          (request.state !== "processing" && request.expiresAt <= Date.now())
                        }
                        onPress={() => {
                          void aunFriends.decide(route.routeId, request, "approve");
                        }}
                      />
                      <Button
                        label={gt`拒绝`}
                        disabled={
                          route.pending ||
                          (request.state !== "processing" && request.expiresAt <= Date.now())
                        }
                        onPress={() => {
                          void aunFriends.decide(route.routeId, request, "reject");
                        }}
                      />
                    </View>
                    {route.pending ? (
                      <Text className="text-foreground-muted">
                        <T>等待桌面确认…</T>
                      </Text>
                    ) : null}
                  </View>
                ))}
                <Button
                  label={gt`刷新申请`}
                  size="compact"
                  onPress={() => {
                    void aunFriends.sync(route.routeId);
                  }}
                />
              </View>
            ))}
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
}
