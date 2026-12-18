import { expect, it, vi } from "vite-plus/test";

const storage = vi.hoisted(() => ({
  value: JSON.stringify({
    version: 2,
    routes: [239, 246, 225].map((host) => ({
      routeId: `route-${host}`,
      phoneAid: "phone.example.net",
      hostAid: `host-${host}.example.net`,
      hostDeviceId: `host-${host}`,
      port: 42000 + host,
      enabled: host !== 225,
      environmentId: `environment-${host}`,
    })),
  }),
}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => storage.value,
  setItemAsync: async (_key: string, value: string) => {
    storage.value = value;
  },
}));
vi.mock("expo-crypto", () => ({ getRandomBytes: (length: number) => new Uint8Array(length) }));
vi.mock("@t3tools/mobile-aun-loopback", () => ({
  getAunLoopbackModule: () => ({
    start: async (_routeId: string, port: number) => ({ port }),
    stop: async () => {},
    close: async () => {},
    addListener: () => ({ remove() {} }),
  }),
}));

import { aunRoutes } from "./service";
import { mobileAunClient } from "./sdk-bridge";

it("WebView 重建后主动恢复全部启用路由，保留端口且不启用已关闭的环境", async () => {
  vi.useFakeTimers();
  const saved = storage.value;
  const commands: Array<{ routeId: string; op: string }> = [];
  const post = (serialized: string) => {
    const command = JSON.parse(serialized);
    commands.push(command);
    mobileAunClient.receive(
      JSON.stringify({
        type: "result",
        routeId: command.routeId,
        id: command.id,
        ...(command.op === "connect"
          ? { value: { aid: "phone.example.net", deviceId: "phone-device" } }
          : {}),
      }),
    );
  };
  try {
    mobileAunClient.attach(post);
    mobileAunClient.receive(JSON.stringify({ type: "host-ready" }));
    await aunRoutes.restore();
    expect(aunRoutes.getSnapshot().routes.map((route) => route.status)).toEqual([
      "ready",
      "ready",
      "disabled",
    ]);

    mobileAunClient.detach();
    expect(aunRoutes.getSnapshot().routes.map((route) => route.status)).toEqual([
      "error",
      "error",
      "disabled",
    ]);
    commands.length = 0;
    mobileAunClient.attach(post);
    mobileAunClient.receive(JSON.stringify({ type: "host-ready" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(
      commands.filter((command) => command.op === "connect").map((command) => command.routeId),
    ).toEqual(["route-239", "route-246"]);
    expect(aunRoutes.getSnapshot().routes.map((route) => route.origin)).toEqual([
      "http://127.0.0.1:42239",
      "http://127.0.0.1:42246",
      undefined,
    ]);
    expect(storage.value).toBe(saved);
  } finally {
    await aunRoutes.setEnvironmentEnabled("environment-239", false);
    await aunRoutes.setEnvironmentEnabled("environment-246", false);
    mobileAunClient.detach();
    vi.useRealTimers();
  }
});
