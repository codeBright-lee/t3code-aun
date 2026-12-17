import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import type { BridgeAgentCatalog } from "./bridge-agent-selection";

export function BridgeAgentPicker(props: {
  readonly catalog: BridgeAgentCatalog;
  readonly selectedAids: ReadonlyArray<string>;
  readonly onChange: (aids: ReadonlyArray<string>) => void;
  readonly onClose: () => void;
  readonly onOtherSettings?: () => void;
  readonly hideAgentIds?: boolean;
}) {
  const gt = useGT();
  const selected = new Set(props.selectedAids);
  return (
    <View className="flex-1 bg-sheet">
      <AppBar title={gt`选择 Agent`} onClose={props.onClose} />
      <ScreenScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Text className="text-sm text-foreground-muted">{gt`可选择多个 Agent，勾选后立即保存，选好直接返回。一次发送，回复在同页分别显示，各自保留独立上下文。`}</Text>
        <View className="overflow-hidden rounded-2xl bg-grouped-card">
          {props.catalog.agents.map((agent) => {
            const checked = selected.has(agent.aid);
            return (
              <Pressable
                key={agent.aid}
                accessibilityRole="checkbox"
                accessibilityLabel={agent.label}
                accessibilityState={{ checked }}
                className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle px-4 py-3 active:opacity-70"
                onPress={() => {
                  const next = new Set(selected);
                  if (!next.delete(agent.aid)) next.add(agent.aid);
                  props.onChange(
                    props.catalog.agents
                      .filter((candidate) => next.has(candidate.aid))
                      .map((candidate) => candidate.aid),
                  );
                }}
              >
                <View className="size-6 items-center justify-center rounded-md border border-border-subtle">
                  {checked ? (
                    <SymbolView
                      name="checkmark"
                      size={18}
                      tintColorClassName="accent-primary-text"
                    />
                  ) : null}
                </View>
                <View className="min-w-0 flex-1 gap-1">
                  <Text className="text-base font-t3-medium text-foreground">{agent.label}</Text>
                  {props.hideAgentIds ? null : (
                    <Text className="text-xs text-foreground-muted" selectable>
                      {agent.aid}
                    </Text>
                  )}
                </View>
              </Pressable>
            );
          })}
        </View>
        {[...selected].some((aid) => !props.catalog.agents.some((agent) => agent.aid === aid)) ? (
          <Button
            label={gt`清除已移除的 Agent`}
            onPress={() =>
              props.onChange(
                [...selected].filter((aid) =>
                  props.catalog.agents.some((agent) => agent.aid === aid),
                ),
              )
            }
          />
        ) : null}
        {props.onOtherSettings ? (
          <Button label={gt`其它模型和设置`} onPress={props.onOtherSettings} />
        ) : null}
      </ScreenScrollView>
    </View>
  );
}
