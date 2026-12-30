import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  listeners: new Set<(state: string) => void>(),
  restore: vi.fn(async () => {}),
  syncAll: vi.fn(async () => {}),
  reportError: vi.fn(),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, listener: (state: string) => void) => {
      harness.listeners.add(listener);
      return { remove: () => harness.listeners.delete(listener) };
    },
  },
}));
vi.mock("./service", () => ({
  aunRoutes: { restore: harness.restore, reportError: harness.reportError },
  aunFriends: { syncAll: harness.syncAll },
}));
vi.mock("./AunSdkHost", () => ({ AunSdkHost: () => null }));

import { AunNetworkProvider } from "./AunNetworkProvider";

it("仅 Android 在返回前台时恢复路由，重复前台通知不重连且卸载时取消监听", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<AunNetworkProvider>测试</AunNetworkProvider>));
    if (process.env.T3_MOBILE_TEST_PLATFORM !== "android") {
      expect(harness.restore).not.toHaveBeenCalled();
      expect(harness.listeners.size).toBe(0);
      return;
    }
    expect(harness.restore).toHaveBeenCalledTimes(1);
    expect(harness.syncAll).toHaveBeenCalledTimes(1);
    const move = (state: string) => {
      for (const listener of harness.listeners) listener(state);
    };
    move("background");
    expect(harness.restore).toHaveBeenCalledTimes(1);
    await act(async () => {
      move("active");
      move("active");
    });
    expect(harness.restore).toHaveBeenCalledTimes(2);
    expect(harness.syncAll).toHaveBeenCalledTimes(2);

    const error = new Error("网关暂不可用");
    harness.restore.mockRejectedValueOnce(error);
    await act(async () => {
      move("background");
      move("active");
    });
    expect(harness.reportError).toHaveBeenCalledWith(error);
    expect(harness.syncAll).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
  expect(harness.listeners.size).toBe(0);
});
