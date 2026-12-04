import { describe, expect, it, vi } from "vite-plus/test";
import { createAunRouteManager } from "./route-manager";
import type { AunNetworkConfig, AunNetworkSnapshot } from "./network";

const saved = {
  phoneAid: "phone.example.org",
  hostAid: "linux.example.org",
  hostDeviceId: "host-device",
  port: 42815,
  enabled: true,
  environmentId: "environment-1",
};

function fixture(
  initial = JSON.stringify(saved),
  beforeWrite: (next: string | null) => Promise<void> = async () => {},
) {
  let value: string | null = initial;
  let snapshot: AunNetworkSnapshot = { status: "disabled" };
  const network = {
    getSnapshot: () => snapshot,
    subscribe: (_subscriber: () => void) => () => {},
    start: vi.fn(async (_config: AunNetworkConfig) => {
      snapshot = { status: "ready", origin: "http://127.0.0.1:42815" };
      return snapshot.origin!;
    }),
    reserve: vi.fn(async (_port?: number) => "http://127.0.0.1:42815"),
    suspend: vi.fn(async () => {
      snapshot = { status: "disabled" };
    }),
    fail: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const manager = createAunRouteManager({
    read: async () => value,
    write: async (next) => {
      await beforeWrite(next);
      value = next;
    },
    network: () => network,
  });
  return { manager, network, read: () => value };
}

describe("Android owned AUN route persistence", () => {
  it("restores the listener before allowing its saved origin while leaving other routes independent", async () => {
    const f = fixture();
    await expect(f.manager.canUseOrigin("https://another-machine.test")).resolves.toBe(true);
    expect(f.network.start).not.toHaveBeenCalled();
    await expect(f.manager.canUseOrigin("http://127.0.0.1:42815")).resolves.toBe(true);
    expect(f.network.reserve).toHaveBeenCalledWith(42815);
    expect(f.network.start).not.toHaveBeenCalled();
  });

  it("does not expose a saved loopback route when restoration fails", async () => {
    const f = fixture();
    f.network.reserve.mockRejectedValueOnce(new Error("Address already in use"));
    await expect(f.manager.canUseOrigin("http://127.0.0.1:42815")).resolves.toBe(false);
    await expect(f.manager.canUseOrigin("https://tailscale.example.org")).resolves.toBe(true);
  });

  it("disabling a registered environment stops only its AUN client and preserves a guarded origin", async () => {
    const f = fixture();
    await f.manager.restore();
    await f.manager.setEnvironmentEnabled("unrelated", false);
    expect(f.network.suspend).not.toHaveBeenCalled();
    await f.manager.setEnvironmentEnabled("environment-1", false);
    expect(f.network.suspend).toHaveBeenCalledOnce();
    await expect(f.manager.canUseOrigin("http://127.0.0.1:42815")).resolves.toBe(true);
    expect(JSON.parse(f.read()!)).toMatchObject({ enabled: false, port: 42815 });
  });

  it("rejects silently replacing a host behind a saved credential", async () => {
    const f = fixture();
    await expect(f.manager.connect({ ...saved, hostAid: "other.example.org" })).rejects.toThrow(
      "Remove the current AUN environment",
    );
    expect(f.network.start).not.toHaveBeenCalled();
  });

  it("binds only the owned origin and rejects a different environment behind a saved route", async () => {
    const f = fixture();
    await f.manager.bindOrigin("https://other.example.org", "other-environment");
    expect(JSON.parse(f.read()!).environmentId).toBe("environment-1");
    await expect(
      f.manager.bindOrigin("http://127.0.0.1:42815", "other-environment"),
    ).rejects.toThrow("different environment");
  });

  it("does not re-enable a route if stopping overtakes a slow connect", async () => {
    const f = fixture();
    let finish!: (origin: string) => void;
    let started!: () => void;
    const starting = new Promise<void>((done) => {
      started = done;
    });
    f.network.start.mockImplementationOnce(() => {
      started();
      return new Promise<string>((done) => {
        finish = done;
      });
    });
    const connecting = f.manager.connect(saved);
    const rejected = expect(connecting).rejects.toThrow("cancelled");
    await starting;
    await f.manager.disconnect();
    finish("http://127.0.0.1:42815");
    await rejected;
    expect(JSON.parse(f.read()!).enabled).toBe(false);
  });

  it("writes a later stop after a slow earlier connect save", async () => {
    let release!: () => void;
    let writing!: () => void;
    const started = new Promise<void>((done) => {
      writing = done;
    });
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    let writes = 0;
    const f = fixture(JSON.stringify(saved), async () => {
      if (++writes === 1) {
        writing();
        await blocked;
      }
    });
    const connecting = f.manager.connect(saved);
    const rejected = expect(connecting).rejects.toThrow("cancelled");
    await started;
    const stopping = f.manager.disconnect();
    release();
    await stopping;
    await rejected;
    expect(f.manager.getSnapshot().saved?.enabled).toBe(false);
    expect(JSON.parse(f.read()!).enabled).toBe(false);
  });

  it("lets a failed unpaired setup be reset without changing a registered route", async () => {
    const f = fixture(JSON.stringify({ ...saved, environmentId: undefined }));
    await f.manager.resetUnpaired();
    expect(f.read()).toBeNull();
    const paired = fixture();
    await expect(paired.manager.resetUnpaired()).rejects.toThrow(
      "Remove the current AUN environment",
    );
    expect(paired.read()).not.toBeNull();
  });

  it("isolates corrupt AUN settings from the original sharing routes", async () => {
    const f = fixture("{corrupt-json");
    await expect(f.manager.canUseOrigin("http://127.0.0.1:42815")).resolves.toBe(false);
    await expect(f.manager.canUseOrigin("https://tailscale.example.org")).resolves.toBe(true);
    await expect(
      f.manager.bindOrigin("https://tailscale.example.org", "old-environment"),
    ).resolves.toBeUndefined();
    await expect(
      f.manager.setEnvironmentEnabled("old-environment", false),
    ).resolves.toBeUndefined();
    await expect(f.manager.removeEnvironment("old-environment")).resolves.toBeUndefined();
    expect(f.network.start).not.toHaveBeenCalled();
  });

  it("stops AUN when only its route is removed while preserving other addresses", async () => {
    const f = fixture();
    await f.manager.restore();
    await f.manager.reconcileRoutes("environment-1", [
      "https://lan.example.org",
      "http://127.0.0.1:42815",
    ]);
    expect(f.network.suspend).not.toHaveBeenCalled();
    await f.manager.reconcileRoutes("unrelated", []);
    expect(f.network.suspend).not.toHaveBeenCalled();
    await f.manager.reconcileRoutes("environment-1", ["https://lan.example.org"]);
    expect(f.network.suspend).toHaveBeenCalledOnce();
    expect(f.read()).toBeNull();
  });

  it("removal shuts down AUN and keeps no pairing secret in its settings", async () => {
    const f = fixture();
    await f.manager.restore();
    await f.manager.removeEnvironment("environment-1");
    expect(f.network.suspend).toHaveBeenCalledOnce();
    expect(f.read()).toBeNull();
  });
});

it("allows a fresh scan to replace an unfinished old AUN setup", async () => {
  const { environmentId: _environmentId, ...unpaired } = saved;
  const f = fixture(JSON.stringify(unpaired));
  await expect(
    f.manager.connect({
      ...unpaired,
      phoneAid: "new-phone.example.org",
      hostAid: "new-linux.example.org",
    }),
  ).resolves.toBe("http://127.0.0.1:42815");
  expect(JSON.parse(f.read()!)).toMatchObject({
    phoneAid: "new-phone.example.org",
    hostAid: "new-linux.example.org",
  });
});

it("does not suspend a newer connection when an aborted earlier scan finishes", async () => {
  const { environmentId: _environmentId, ...unpaired } = saved;
  const f = fixture(JSON.stringify(unpaired));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  f.network.start.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const abort = new AbortController();
  const oldConnection = f.manager.connect({ ...unpaired, signal: abort.signal });
  const rejected = expect(oldConnection).rejects.toThrow("cancelled");
  await started.promise;
  abort.abort();
  await f.manager.connect({ ...unpaired, hostAid: "new-linux.example.org" });
  finish.resolve("http://127.0.0.1:42815");
  await rejected;
  expect(f.network.suspend).not.toHaveBeenCalled();
  expect(f.manager.getSnapshot()).toMatchObject({
    status: "ready",
    saved: { enabled: true, hostAid: "new-linux.example.org" },
  });
});

it("only resets the unpaired route owned by the failed scan", async () => {
  const { environmentId: _environmentId, ...unpaired } = saved;
  const f = fixture(JSON.stringify(unpaired));
  const oldScan = new AbortController();
  const newScan = new AbortController();
  await f.manager.connect({ ...unpaired, signal: oldScan.signal });
  oldScan.abort();
  await f.manager.connect({
    ...unpaired,
    hostAid: "new-linux.example.org",
    signal: newScan.signal,
  });
  await f.manager.resetUnpaired(oldScan.signal);
  expect(f.network.suspend).not.toHaveBeenCalled();
  expect(JSON.parse(f.read()!)).toMatchObject({ enabled: true, hostAid: "new-linux.example.org" });
  await f.manager.resetUnpaired(newScan.signal);
  expect(f.network.suspend).toHaveBeenCalledOnce();
  expect(f.read()).toBeNull();
});
