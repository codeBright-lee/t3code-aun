import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, Pressable, Share, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { CopyTextButton } from "./CopyTextButton";

export function AssistantReplyActions(props: {
  readonly text: string;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const sizing = useAndroidControlSizing();
  const buttonSize = Platform.OS === "android" ? sizing.buttonSize : 28;
  const iconSize = Platform.OS === "android" ? sizing.smallIconSize : 13;
  const hasText = props.text.trim().length > 0;
  if (!hasText && !props.children) return null;

  return (
    <View className="mt-1 flex-row items-center gap-1">
      {hasText ? (
        <>
          <CopyTextButton
            accessibilityLabel={gt`Copy message`}
            text={props.text}
            tintColorClassName="accent-icon-subtle"
            buttonSize={buttonSize}
            iconSize={iconSize}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Share response`}
            onPress={() => {
              void Haptics.selectionAsync();
              Share.share({ message: props.text }).catch((cause: unknown) =>
                console.error("Failed to share response.", cause),
              );
            }}
            className="h-7 w-7 items-center justify-center"
            style={
              Platform.OS === "android" ? { width: buttonSize, height: buttonSize } : undefined
            }
          >
            <SymbolView
              name="square.and.arrow.up"
              size={iconSize}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          </Pressable>
        </>
      ) : null}
      {props.children}
    </View>
  );
}
