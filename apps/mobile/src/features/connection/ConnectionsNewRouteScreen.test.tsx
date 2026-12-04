import type { ReactNode } from "react";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    scan: undefined as undefined | ((result: { data: string }) => Promise<void>),
    connectAun: vi.fn(),
    resetUnpaired: vi.fn(),
    changePairingUrl: vi.fn(),
    platform: "android",
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
  Platform: {
    get OS() {
      return harness.platform;
    },
  },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useFocusEffect: (callback: () => void | (() => void)) => useEffect(callback, [callback]),
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned: typeof harness.scan }) => {
    harness.scan = onBarcodeScanned;
    return null;
  },
  useCameraPermissions: () => [{ granted: true }, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./aun-sharing/AunNetworkEntry", () => ({ AunNetworkEntry: () => null }));
vi.mock("./aun-sharing/pair-environment", () => ({ connectAunEnvironment: harness.connectAun }));
vi.mock("./aun-sharing/service", () => ({
  aunRoutes: {
    getSnapshot: () => ({ saved: null }),
    resetUnpaired: harness.resetUnpaired,
    reportError: vi.fn(),
  },
}));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: harness.changePairingUrl,
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";
import { createAunEnrollmentQr } from "@t3tools/shared/aunEnrollment";

it("connects from the QR scan using the transport supported by the native build", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.platform = "android";
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  const fields = {
    ownershipId: "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e",
    hostAid: "host.example.net",
    hostDeviceId: "host-device",
    pairingCode: "pair-code",
    expiresAt: 60_000,
  };
  let finish!: () => void;
  harness.connectAun.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const scan = harness.scan!;
    if (process.env.T3_MOBILE_TEST_PLATFORM !== "android") {
      await act(async () => {
        await scan({ data: "http://192.168.1.2:3773/pair#token=ordinary-code" });
      });
      expect(harness.changePairingUrl).toHaveBeenCalledWith(
        "http://192.168.1.2:3773/pair#token=ordinary-code",
      );
      expect(harness.connectAun).not.toHaveBeenCalled();
      return;
    }
    const qr = createAunEnrollmentQr(fields);
    let first!: Promise<void>;
    act(() => {
      first = scan({ data: qr });
      void scan({ data: qr });
    });
    await act(async () => {
      finish();
      await first;
    });
    expect(harness.connectAun).toHaveBeenCalledWith({
      ...fields,
      pairingInput: fields.pairingCode,
      routeFor: undefined,
      missingCodeMessage: expect.any(String),
      signal: expect.any(AbortSignal),
    });
    expect(harness.leaveSettingsPage).toHaveBeenCalledOnce();
    await act(async () => {
      await scan({ data: qr });
    });
    expect(harness.connectAun).toHaveBeenCalledOnce();
    expect(harness.changePairingUrl).not.toHaveBeenCalled();
    expect(harness.connectPress).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("unlocks the scanner after failed enrollment and preserves ordinary iOS QR scanning", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.platform = "android";
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  harness.connectAun.mockRejectedValue(new Error("AUN connection failed"));
  harness.resetUnpaired.mockResolvedValue(undefined);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const scan = harness.scan!;
    const qr = createAunEnrollmentQr({
      ownershipId: "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e",
      hostAid: "host.example.net",
      hostDeviceId: "host-device",
      pairingCode: "pair-code",
      expiresAt: 60_000,
    });
    await act(async () => {
      await scan({ data: qr });
    });
    await act(async () => {
      await scan({ data: qr });
    });
    expect(harness.connectAun).toHaveBeenCalledTimes(
      process.env.T3_MOBILE_TEST_PLATFORM === "android" ? 2 : 0,
    );
    expect(harness.resetUnpaired).toHaveBeenCalledTimes(
      process.env.T3_MOBILE_TEST_PLATFORM === "android" ? 2 : 0,
    );
    harness.platform = "ios";
    await act(async () => {
      await scan({ data: "http://192.168.1.2:3773/pair#token=ordinary-code" });
    });
    expect(harness.changePairingUrl).toHaveBeenCalledWith(
      "http://192.168.1.2:3773/pair#token=ordinary-code",
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')?.value).toBe(
      "ordinary-code",
    );
  } finally {
    act(() => root.unmount());
  }
});

it("does not import or navigate after the enrollment screen is unmounted", async () => {
  if (process.env.T3_MOBILE_TEST_PLATFORM !== "android") return;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  harness.connectAun.mockImplementationOnce(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("AUN connection cancelled")), {
          once: true,
        }),
      ),
  );
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
  const qr = createAunEnrollmentQr({
    ownershipId: "3a3fc8fb-7b18-4aa9-a7ce-84c568c4321e",
    hostAid: "host.example.net",
    hostDeviceId: "host-device",
    pairingCode: "pair-code",
    expiresAt: 60_000,
  });
  let pending!: Promise<void>;
  act(() => {
    pending = harness.scan!({ data: qr });
  });
  act(() => root.unmount());
  await act(async () => {
    await pending;
  });
  expect(harness.connectAun).toHaveBeenCalledOnce();
  expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
});

it("does not show another feature's error as a pairing failure", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = "Could not send the message.";
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));

  expect(container.textContent).not.toContain("Could not send the message.");
  expect(container.textContent).toContain("For machines on your local network or tailnet.");

  act(() => root.unmount());
  // Leaving the form must not wipe an error that belongs to another screen.
  expect(harness.pendingConnectionError).toBe("Could not send the message.");
});

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

function mountForm() {
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
  const address = () => el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  const submit = () => el.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
  const setAddress = (v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(address(), v);
      address().dispatchEvent(new Event("input", { bubbles: true }));
    });
  return { address, submit, setAddress, unmount: () => act(() => root.unmount()) };
}

it("keeps a reopened or unfocused form open when an earlier pairing succeeds", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;

  type Outcome = { ok: boolean; error: string | null };
  const firstPairing = Promise.withResolvers<Outcome>();
  const blurredPairing = Promise.withResolvers<Outcome>();
  const finish = (d: PromiseWithResolvers<Outcome>) =>
    act(async () => {
      d.resolve({ ok: true, error: null });
      await d.promise;
    });
  harness.connectPress
    .mockReturnValueOnce(firstPairing.promise)
    .mockReturnValueOnce(blurredPairing.promise)
    .mockResolvedValueOnce({ ok: true, error: null });

  const first = mountForm();
  let second: ReturnType<typeof mountForm> | undefined;
  try {
    first.setAddress("http://100.82.53.91:3773");
    act(() => first.submit().click());
    first.unmount();

    second = mountForm();
    second.setAddress("http://100.82.53.92:3773");
    await finish(firstPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.navigation.dispatch).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.address().value).toBe("http://100.82.53.92:3773");

    act(() => second!.submit().click());
    harness.isFocused = false;
    await finish(blurredPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.submit().disabled).toBe(false);

    harness.isFocused = true;
    await act(async () => second!.submit().click());
    expect(harness.haptics).toHaveBeenCalledWith("success");
    expect(harness.leaveSettingsPage).toHaveBeenCalledWith(
      harness.navigation,
      false,
      "SettingsEnvironments",
    );
  } finally {
    first.unmount();
    second?.unmount();
  }
});
