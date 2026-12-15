import type { ReactNode } from "react";
import { View } from "react-native";
import { useGT } from "gt-react-native";
import { AppText as Text } from "../../components/ui/AppText";
import type { BridgeAgent, splitBridgeAgentReplies } from "./bridge-agent-selection";

export function BridgeAgentReplyCards(props: {
  readonly agents: ReadonlyArray<BridgeAgent>;
  readonly replies: NonNullable<ReturnType<typeof splitBridgeAgentReplies>>;
  readonly active: boolean;
  readonly renderReply: (text: string, aid: string) => ReactNode;
}) {
  const gt = useGT();
  return (
    <View className="gap-3">
      {props.agents.map((agent) => {
        const reply = props.replies.find((reply) => reply.aid === agent.aid);
        const status =
          reply?.status === "failed"
            ? gt`未完成`
            : reply
              ? props.active
                ? gt`已收到回复`
                : gt`已回复`
              : props.active
                ? gt`等待回复…`
                : gt`未收到回复`;
        return (
          <View
            key={agent.aid}
            className="gap-3 rounded-2xl border border-border-subtle bg-grouped-card p-4"
          >
            <View className="flex-row items-center justify-between gap-3">
              <Text
                className="min-w-0 flex-1 text-base font-t3-semibold text-foreground"
                numberOfLines={1}
              >
                {agent.label}
              </Text>
              <Text
                className={
                  reply?.status === "failed"
                    ? "text-xs text-danger-foreground"
                    : "text-xs text-foreground-muted"
                }
                accessibilityLiveRegion="polite"
              >
                {status}
              </Text>
            </View>
            {reply ? props.renderReply(reply.text, agent.aid) : null}
          </View>
        );
      })}
    </View>
  );
}
