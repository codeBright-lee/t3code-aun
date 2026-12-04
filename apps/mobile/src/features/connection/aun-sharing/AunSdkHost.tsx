import aunSdkScript from "@t3tools/mobile-aun-sdk";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import { WebView } from "react-native-webview";

import { mobileAunClient } from "./sdk-bridge";
import { AUN_SDK_ORIGIN, aunSdkDocument, canNavigateAunSdk } from "./sdk-document";

const SEED_KEY = "t3.aun-network.encryption-seed.v1";
let seedPromise: Promise<string> | undefined;

function encryptionSeed(): Promise<string> {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    const existing = await SecureStore.getItemAsync(SEED_KEY);
    if (existing !== null) {
      if (!/^[0-9a-f]{64}$/.test(existing)) throw new Error("AUN secure identity seed is invalid");
      return existing;
    }
    const created = Array.from(ExpoCrypto.getRandomBytes(32), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    await SecureStore.setItemAsync(SEED_KEY, created, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    return created;
  })().catch((error: unknown) => {
    seedPromise = undefined;
    throw error;
  });
  return seedPromise;
}

export function AunSdkHost() {
  const snapshot = useSyncExternalStore(mobileAunClient.subscribe, mobileAunClient.getSnapshot);
  if (Platform.OS !== "android" || !snapshot.enabled) return null;
  return <AunSdkDocumentHost key={snapshot.hostKey} />;
}

function AunSdkDocumentHost() {
  const webView = useRef<WebView<object>>(null);
  const generation = useRef<number | undefined>(undefined);
  const [source, setSource] = useState<{ html: string; baseUrl: string } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the native WebView command bridge for the lifetime of this SDK realm
  useLayoutEffect(() => {
    generation.current = mobileAunClient.attach((serialized) => {
      const view = webView.current;
      if (!view) throw new Error("AUN SDK host is unavailable");
      const input = serialized.replace(/</g, "\\u003c");
      view.injectJavaScript(`window.T3AunSdk.command(${input});true;`);
    });
    const current = generation.current;
    return () => {
      webView.current?.injectJavaScript("window.T3AunSdk?.shutdown();true;");
      mobileAunClient.detach(new Error("AUN SDK host stopped"), current);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the device secure seed before booting the isolated browser SDK
  useEffect(() => {
    let active = true;
    void encryptionSeed()
      .then((seed) => {
        if (active)
          setSource({ html: aunSdkDocument(seed, aunSdkScript), baseUrl: AUN_SDK_ORIGIN });
      })
      .catch(() => {
        if (active)
          mobileAunClient.detach(
            new Error("AUN secure identity storage is unavailable"),
            generation.current,
          );
      });
    return () => {
      active = false;
    };
  }, []);

  const stopped = () =>
    mobileAunClient.detach(new Error("AUN SDK host stopped"), generation.current);
  if (!source) return null;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", width: 1, height: 1, opacity: 0, overflow: "hidden" }}
    >
      <WebView<object>
        ref={webView}
        source={source}
        originWhitelist={[AUN_SDK_ORIGIN]}
        javaScriptEnabled
        domStorageEnabled
        scrollEnabled={false}
        bounces={false}
        mixedContentMode="never"
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        webviewDebuggingEnabled={false}
        onShouldStartLoadWithRequest={(request) => canNavigateAunSdk(request.url)}
        onMessage={(event) => mobileAunClient.receive(event.nativeEvent.data, generation.current)}
        onError={stopped}
        onHttpError={stopped}
        onContentProcessDidTerminate={stopped}
        onRenderProcessGone={stopped}
        style={{ width: 1, height: 1 }}
      />
    </View>
  );
}
