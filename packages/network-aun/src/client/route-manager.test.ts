import { describe, expect, it, vi } from "vite-plus/test";
import { createAunRouteManager } from "./route-manager.ts";
import type { AunNetworkConfig, AunNetworkSnapshot } from "./network.ts";

const legacyRoute = {
  phoneAid: "phone.example.org",
  hostAid: "linux-239.example.org",
  hostDeviceId: "host-239",
  port: 42815,
  enabled: true,
  environmentId: "environment-239",
};

function makeNetwork(port: number) {
  let snapshot: AunNetworkSnapshot = { status: "disabled" };
  return {
    getSnapshot: () => snapshot,
    subscribe: (_subscriber: () => void) => () => {},
    start: vi.fn(async (_config: AunNetworkConfig) => {
      snapshot = { status: "ready", origin: `http://127.0.0.1:${port}` };
      return snapshot.origin!;
    }),
    reserve: vi.fn(async (_port?: number) => `http://127.0.0.1:${port}`),
    suspend: vi.fn(async () => {
      snapshot = { status: "disabled" };
    }),
    fail: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
}

function fixture(initial: string | null = JSON.stringify(legacyRoute)) {
  let value = initial;
  const networks = new Map<string, ReturnType<typeof makeNetwork>>();
  let nextId = 0;
  const manager = createAunRouteManager({
    read: async () => value,
    write: async (next) => {
      value = next;
    },
    network: (routeId) => {
      let network = networks.get(routeId);
      if (!network) {
        network = makeNetwork(42815 + networks.size);
        networks.set(routeId, network);
      }
      return network;
    },
    createId: () => `route-${++nextId}`,
  });
  return { manager, networks, read: () => value };
}

function blockNextStart(network: ReturnType<typeof makeNetwork>) {
  let markStarted!: () => void;
  let finish!: (origin: string) => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  network.start.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
        markStarted();
      }),
  );
  return { started, finish: (origin: string) => finish(origin) };
}

describe("Android AUN peer routes", () => {
  it("订阅者在通知中重新订阅时，每次状态变化只通知一次", async () => {
    const { manager } = fixture(null);
    let notifications = 0;
    let unsubscribe: () => void;
    const subscriber = () => {
      notifications += 1;
      if (notifications < 3) {
        unsubscribe();
        unsubscribe = manager.subscribe(subscriber);
      }
    };
    unsubscribe = manager.subscribe(subscriber);
    try {
      await manager.load();
      expect(notifications).toBe(1);
      expect(manager.getSnapshot().loaded).toBe(true);
      manager.reportError(new Error("连接中断"));
      expect(notifications).toBe(2);
      expect(manager.getSnapshot().error).toBe("连接中断");
    } finally {
      unsubscribe();
    }
  });

  it("migrates a saved route and adds another peer for the same phone AID", async () => {
    const f = fixture();
    await f.manager.load();
    await f.manager.restore();
    await expect(
      f.manager.connect({
        phoneAid: legacyRoute.phoneAid,
        hostAid: "linux-246.example.org",
        hostDeviceId: "host-246",
      }),
    ).resolves.toBe("http://127.0.0.1:42816");
    await f.manager.bindOrigin("http://127.0.0.1:42816", "environment-246");

    expect(f.manager.getSnapshot().routes).toHaveLength(2);
    expect(f.manager.getSnapshot().routes.map(({ saved }) => saved.phoneAid)).toEqual([
      legacyRoute.phoneAid,
      legacyRoute.phoneAid,
    ]);
    expect(f.manager.getSnapshot().routes.map(({ saved }) => saved.hostAid)).toEqual([
      legacyRoute.hostAid,
      "linux-246.example.org",
    ]);
    expect(JSON.parse(f.read()!).version).toBe(2);
  });

  it("restores every enabled local listener on its own port", async () => {
    const f = fixture();
    await f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: "linux-246.example.org",
      hostDeviceId: "host-246",
    });
    await f.manager.bindOrigin("http://127.0.0.1:42816", "environment-246");
    await f.manager.restore();

    expect(f.networks.get("route-1")?.start).toHaveBeenCalledWith(
      expect.objectContaining({ port: 42815, hostAid: legacyRoute.hostAid }),
    );
    expect(f.networks.get("route-2")?.start).toHaveBeenCalledWith(
      expect.objectContaining({ hostAid: "linux-246.example.org" }),
    );
  });

  it("stopping and removing one environment leaves the other peer active", async () => {
    const f = fixture();
    await f.manager.restore();
    await f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: "linux-246.example.org",
      hostDeviceId: "host-246",
    });
    await f.manager.bindOrigin("http://127.0.0.1:42816", "environment-246");

    await f.manager.setEnvironmentEnabled("environment-246", false);
    expect(f.networks.get("route-1")?.suspend).not.toHaveBeenCalled();
    expect(f.networks.get("route-2")?.suspend).toHaveBeenCalledOnce();
    await f.manager.removeEnvironment("environment-246");
    expect(f.networks.get("route-2")?.dispose).toHaveBeenCalledOnce();
    expect(f.manager.getSnapshot().routes.map(({ saved }) => saved.environmentId)).toEqual([
      "environment-239",
    ]);
  });

  it("will not replace a different peer behind a registered environment", async () => {
    const f = fixture();
    await expect(
      f.manager.connect({
        phoneAid: legacyRoute.phoneAid,
        hostAid: "different-host.example.org",
        hostDeviceId: "other-device",
        routeFor: "environment-239",
      }),
    ).rejects.toThrow("Remove the current AUN environment");
    expect(f.networks).toHaveLength(0);
  });

  it("uses routeFor to reuse the saved environment route", async () => {
    const f = fixture();
    await f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: legacyRoute.hostAid,
      hostDeviceId: legacyRoute.hostDeviceId,
      routeFor: "environment-239",
    });

    expect(f.manager.getSnapshot().routes).toHaveLength(1);
    expect(f.networks.get("route-1")?.start).toHaveBeenCalledWith(
      expect.not.objectContaining({ routeFor: "environment-239" }),
    );
  });

  it("waits for restore to finish before starting a scan on the same route", async () => {
    const f = fixture();
    await f.manager.load();
    await f.manager.canUseOrigin("http://127.0.0.1:42815");
    const network = f.networks.get("route-1")!;
    const blocked = blockNextStart(network);

    const restoring = f.manager.restore();
    await blocked.started;
    const connecting = f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: legacyRoute.hostAid,
      hostDeviceId: legacyRoute.hostDeviceId,
      ownershipId: "scan-ownership",
    });
    await Promise.resolve();
    const startsBeforeRestoreFinishes = network.start.mock.calls.length;

    blocked.finish("http://127.0.0.1:42815");
    await Promise.all([restoring, connecting]);

    expect(startsBeforeRestoreFinishes).toBe(1);
    expect(network.start).toHaveBeenCalledTimes(2);
  });

  it("lets foreground restore join an in-progress scan on the same route", async () => {
    const f = fixture();
    await f.manager.load();
    await f.manager.canUseOrigin("http://127.0.0.1:42815");
    const network = f.networks.get("route-1")!;
    const blocked = blockNextStart(network);

    const connecting = f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: legacyRoute.hostAid,
      hostDeviceId: legacyRoute.hostDeviceId,
      ownershipId: "scan-ownership",
    });
    await blocked.started;
    const restoring = f.manager.restore();
    await Promise.resolve();
    const startsBeforeScanFinishes = network.start.mock.calls.length;

    blocked.finish("http://127.0.0.1:42815");
    await Promise.all([restoring, connecting]);

    expect(startsBeforeScanFinishes).toBe(1);
    expect(network.start).toHaveBeenCalledOnce();
  });

  it("does not expose a saved loopback route when its listener cannot be restored", async () => {
    const f = fixture();
    const origin = "http://127.0.0.1:42815";
    await expect(f.manager.canUseOrigin(origin)).resolves.toBe(true);
    f.networks.get("route-1")!.reserve.mockRejectedValueOnce(new Error("Address already in use"));
    await expect(f.manager.canUseOrigin(origin)).resolves.toBe(false);
    await expect(f.manager.canUseOrigin("https://another-machine.test")).resolves.toBe(true);
  });

  it("cleans up only the unpaired scan that was cancelled", async () => {
    const f = fixture(null);
    const first = new AbortController();
    const second = new AbortController();
    const original = f.networks;
    await f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: legacyRoute.hostAid,
      hostDeviceId: legacyRoute.hostDeviceId,
      signal: first.signal,
    });
    first.abort();
    await f.manager.connect({
      phoneAid: legacyRoute.phoneAid,
      hostAid: "linux-246.example.org",
      hostDeviceId: "host-246",
      signal: second.signal,
    });
    await f.manager.resetUnpaired(first.signal);
    expect(original.get("route-1")?.dispose).toHaveBeenCalledOnce();
    await f.manager.resetUnpaired(second.signal);
    expect(original.get("route-2")?.dispose).toHaveBeenCalledOnce();
    expect(f.read()).toBeNull();
  });
});
