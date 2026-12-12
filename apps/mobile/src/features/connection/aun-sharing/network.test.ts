import { describe, expect, it, vi } from "vite-plus/test";
import {
  createTunnel,
  encodeBase64,
  type TunnelFrame,
  type TunnelStream,
} from "@t3tools/network-aun/mobile";

import { createAunNetwork, type AunSocketEvent, type NetworkClient } from "./network";
import { createAunFriends } from "./friends";
import { createAunRouteManager } from "./route-manager";

const phone = { aid: "phone.example.org", deviceId: "phone-device" };
const host = { aid: "linux.example.org", deviceId: "linux-device" };
const routeId = "route-1";
const config = { phoneAid: phone.aid, hostAid: host.aid, hostDeviceId: host.deviceId };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(
  prepare?: () => Promise<unknown>,
  onOpen?: (stream: TunnelStream) => void,
  friends?: ReturnType<typeof createAunFriends>,
) {
  let socketEvent: (event: AunSocketEvent) => void = () => {};
  let incoming: Parameters<NetworkClient["onMessage"]>[1] = () => {};
  const opened = deferred<TunnelStream>();
  const read = deferred<void>();
  const written = deferred<void>();
  const native = {
    start: vi.fn(async (_routeId: string, _port?: number) => ({ port: 42815 })),
    stop: vi.fn(async (_routeId: string) => {}),
    write: vi.fn(async (_routeId: string, _streamId: string, _data: string) => {
      written.resolve();
    }),
    ackRead: vi.fn((_routeId: string, _id: string) => {
      read.resolve();
    }),
    endOutput: vi.fn(async (_routeId: string, _id: string) => {}),
    close: vi.fn(async (_routeId: string, _id: string) => {}),
    addListener: (_event: "onSocket", handler: typeof socketEvent) => {
      socketEvent = handler;
      return { remove: vi.fn() };
    },
  };
  const sent: TunnelFrame[] = [];
  const server = createTunnel({
    accept: (peer) => peer.aid === phone.aid && peer.deviceId === phone.deviceId,
    send: async (_peer, payload) => {
      incoming({ fromAid: host.aid, fromDeviceId: host.deviceId, payload });
    },
    onOpen: (_peer, stream) => {
      opened.resolve(stream);
      onOpen?.(stream);
    },
  });
  const client: NetworkClient = {
    connect: vi.fn(async () => phone),
    close: vi.fn(async (_routeId: string) => {}),
    send: async ({ payload }) => {
      sent.push(payload as TunnelFrame);
      await server.receive(phone, payload);
    },
    onMessage: (_routeId, handler) => {
      incoming = handler;
      return () => {
        incoming = () => {};
      };
    },
  };
  let nextId = 0;
  const network = createAunNetwork({
    native,
    client,
    routeId,
    prepare,
    friends,
    createId: () => `mobile-stream-${String(++nextId).padStart(32, "0")}`,
  });
  return {
    network,
    native,
    client,
    server,
    opened,
    read,
    written,
    sent,
    emit: (event: Omit<AunSocketEvent, "routeId">) => socketEvent({ ...event, routeId }),
    receive: (fromAid: string, fromDeviceId: string, payload: Record<string, unknown>) =>
      incoming({ fromAid, fromDeviceId, payload }),
    close: async () => {
      await network.dispose();
      server.close();
    },
  };
}

describe("Android AUN network adapter", () => {
  it("restores a stopped SDK when the T3 runtime retries its saved loopback connection", async () => {
    let saved = JSON.stringify({ ...config, port: 42815, enabled: true, environmentId: "env-1" });
    const f = fixture(() => manager.restore());
    const manager = createAunRouteManager({
      read: async () => saved,
      write: async (value) => {
        saved = value!;
      },
      network: () => f.network,
      createId: () => routeId,
    });
    try {
      await manager.restore();
      expect(f.client.connect).toHaveBeenCalledTimes(1);
      expect(f.client.connect).toHaveBeenCalledWith(
        expect.objectContaining({ ownerAid: host.aid, hostDeviceId: host.deviceId }),
      );
      manager.sdkStateChanged(routeId, "error", "AUN SDK host stopped");
      expect(f.network.getSnapshot().status).toBe("error");
      const closed = deferred<undefined>();
      f.native.close.mockImplementationOnce(async () => {
        closed.resolve(undefined);
      });
      f.emit({ type: "open", streamId: "after-sdk-stopped" });
      const stream = await Promise.race([f.opened.promise, closed.promise]);
      expect(stream).toBeDefined();
      await stream!.accept();
      await f.read.promise;
      expect(f.client.connect).toHaveBeenCalledTimes(2);
      expect(f.native.ackRead).toHaveBeenCalledWith(routeId, "after-sdk-stopped");
      expect(manager.getSnapshot().routes[0]?.saved.enabled).toBe(true);
    } finally {
      await f.close();
    }
  });

  it("restores once for concurrent reconnects and keeps ready streams running", async () => {
    const connected = deferred<void>();
    const connecting = deferred<void>();
    const reading = deferred<void>();
    const f = fixture(
      () => manager.restore(),
      (stream) => {
        void stream.accept();
      },
    );
    const manager = createAunRouteManager({
      read: async () => JSON.stringify({ ...config, port: 42815, enabled: true }),
      write: async () => {},
      network: () => f.network,
      createId: () => routeId,
    });
    const acknowledged = new Set<string>();
    f.native.ackRead.mockImplementation((_routeId: string, id: string) => {
      acknowledged.add(id);
      if (acknowledged.size === 3) reading.resolve();
    });
    try {
      await manager.restore();
      manager.sdkStateChanged(routeId, "error", "AUN Gateway disconnected");
      vi.mocked(f.client.connect).mockImplementationOnce(async () => {
        connecting.resolve();
        await connected.promise;
        return phone;
      });
      f.emit({ type: "open", streamId: "retry-1" });
      f.emit({ type: "open", streamId: "retry-2" });
      await connecting.promise;
      expect(f.client.connect).toHaveBeenCalledTimes(2);
      connected.resolve();
      await manager.restore();
      f.emit({ type: "open", streamId: "already-ready" });
      await reading.promise;
      expect(acknowledged).toEqual(new Set(["retry-1", "retry-2", "already-ready"]));
      expect(f.client.connect).toHaveBeenCalledTimes(2);
      expect(f.native.close).not.toHaveBeenCalled();
    } finally {
      connected.resolve();
      await f.close();
    }
  });

  it("allows the next T3 retry after a failed restore without losing the saved route", async () => {
    const attempts: Array<Promise<unknown>> = [];
    const f = fixture(() => {
      const attempt = manager.restore();
      attempts.push(attempt);
      return attempt;
    });
    const manager = createAunRouteManager({
      read: async () => JSON.stringify({ ...config, port: 42815, enabled: true }),
      write: async () => {},
      network: () => f.network,
      createId: () => routeId,
    });
    try {
      await manager.restore();
      manager.sdkStateChanged(routeId, "error", "AUN SDK host stopped");
      vi.mocked(f.client.connect).mockRejectedValueOnce(new Error("Gateway unavailable"));
      f.emit({ type: "open", streamId: "failed-retry" });
      await expect(attempts[0]).rejects.toThrow("Gateway unavailable");
      expect(f.native.close).toHaveBeenCalledWith(routeId, "failed-retry");
      expect(manager.getSnapshot().routes[0]?.saved.enabled).toBe(true);
      f.emit({ type: "open", streamId: "next-retry" });
      await (await f.opened.promise).accept();
      await f.read.promise;
      expect(f.client.connect).toHaveBeenCalledTimes(3);
      expect(f.native.ackRead).toHaveBeenCalledWith(routeId, "next-retry");
    } finally {
      await f.close();
    }
  });

  it("does not open a tunnel for a native socket closed while restoring", async () => {
    const release = deferred<void>();
    const prepare = vi.fn(async () => {
      await release.promise;
      await f.network.start(config);
    });
    const f = fixture(prepare);
    try {
      await f.network.reserve(42815);
      f.emit({ type: "open", streamId: "closed-before-ready" });
      f.emit({ type: "close", streamId: "closed-before-ready" });
      release.resolve();
      await prepare.mock.results[0]!.value;
      expect(f.sent).toHaveLength(0);
      expect(f.native.ackRead).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await f.close();
    }
  });

  it("keeps a saved route disabled when the runtime retries its reserved port", async () => {
    const closed = deferred<void>();
    const f = fixture(() => manager.restore());
    f.native.close.mockImplementationOnce(async () => {
      closed.resolve();
    });
    const manager = createAunRouteManager({
      read: async () => JSON.stringify({ ...config, port: 42815, enabled: false }),
      write: async () => {},
      network: () => f.network,
      createId: () => routeId,
    });
    try {
      await manager.canUseOrigin("http://127.0.0.1:42815");
      f.emit({ type: "open", streamId: "disabled-route" });
      await closed.promise;
      expect(f.client.connect).not.toHaveBeenCalled();
      expect(f.native.close).toHaveBeenCalledWith(routeId, "disabled-route");
      expect(f.native.ackRead).not.toHaveBeenCalled();
      expect(manager.getSnapshot().routes[0]?.saved.enabled).toBe(false);
    } finally {
      await f.close();
    }
  });

  it("cancels a pending reconnect when the user disables the saved route", async () => {
    const release = deferred<void>();
    const connecting = deferred<void>();
    const f = fixture(() => manager.restore());
    let saved = JSON.stringify({ ...config, port: 42815, enabled: true, environmentId: "env-1" });
    const manager = createAunRouteManager({
      read: async () => saved,
      write: async (value) => {
        saved = value!;
      },
      network: () => f.network,
      createId: () => routeId,
    });
    try {
      await manager.restore();
      manager.sdkStateChanged(routeId, "error", "AUN SDK host stopped");
      vi.mocked(f.client.connect).mockImplementationOnce(async () => {
        connecting.resolve();
        await release.promise;
        return phone;
      });
      f.emit({ type: "open", streamId: "disabled-during-retry" });
      await connecting.promise;
      const rejected = expect(manager.restore()).rejects.toThrow("cancelled");
      await manager.disconnect("env-1");
      release.resolve();
      await rejected;
      expect(f.network.getSnapshot().status).toBe("disabled");
      expect(manager.getSnapshot().routes[0]?.saved.enabled).toBe(false);
      expect(f.native.close).toHaveBeenCalledWith(routeId, "disabled-during-retry");
      expect(f.native.ackRead).not.toHaveBeenCalled();
      expect(f.sent).toHaveLength(0);
    } finally {
      release.resolve();
      await f.close();
    }
  });

  it("reserves the loopback address without waiting for the Gateway", async () => {
    const f = fixture();
    try {
      await expect(f.network.reserve(42815)).resolves.toBe("http://127.0.0.1:42815");
      expect(f.network.getSnapshot().status).toBe("disabled");
      f.emit({ type: "open", streamId: "before-sdk-ready" });
      expect(f.native.close).toHaveBeenCalledWith(routeId, "before-sdk-ready");
      expect(f.native.ackRead).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it("does not read native TCP bytes until the fixed host accepts the stream", async () => {
    const f = fixture();
    try {
      expect(await f.network.start(config)).toBe("http://127.0.0.1:42815");
      f.emit({ type: "open", streamId: "tcp-1" });
      const remote = await f.opened.promise;
      expect(f.native.ackRead).not.toHaveBeenCalled();
      remote.accept();
      await f.read.promise;
      expect(f.native.ackRead).toHaveBeenCalledWith(routeId, "tcp-1");
    } finally {
      await f.close();
    }
  });

  it("forwards binary bytes in both directions and waits for native writes before acknowledging consumption", async () => {
    const f = fixture();
    const releaseWrite = deferred<void>();
    f.native.write.mockImplementation(async () => {
      f.written.resolve();
      await releaseWrite.promise;
    });
    try {
      await f.network.start(config);
      f.emit({ type: "open", streamId: "tcp-2" });
      const remote = await f.opened.promise;
      const received = deferred<Uint8Array>();
      remote.onData(async (data) => {
        received.resolve(data);
      });
      remote.accept();
      await f.read.promise;
      const data = new Uint8Array([0, 255, 13, 10]);
      f.emit({ type: "data", streamId: "tcp-2", data: encodeBase64(data) });
      expect(await received.promise).toEqual(data);
      await remote.write(data);
      await f.written.promise;
      expect(f.native.write).toHaveBeenCalledWith(routeId, "tcp-2", encodeBase64(data));
      expect(f.sent.filter((frame) => frame.kind === "ack")).toHaveLength(0);
      releaseWrite.resolve();
    } finally {
      releaseWrite.resolve();
      await f.close();
    }
  });

  it("never accepts a stream from a different host device", async () => {
    const f = fixture();
    try {
      await f.network.start(config);
      f.receive(host.aid, "another-device", {
        type: "t3.network.v1",
        v: 1,
        kind: "open",
        id: "injected",
      });
      expect(f.native.write).not.toHaveBeenCalled();
      expect(f.native.ackRead).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("does not start a client after disabling during loopback reservation", async () => {
    const f = fixture();
    const binding = deferred<{ port: number }>();
    const started = deferred<void>();
    f.native.start.mockImplementationOnce(() => {
      started.resolve();
      return binding.promise;
    });
    try {
      const connecting = f.network.start(config);
      const rejected = expect(connecting).rejects.toThrow("cancelled");
      await started.promise;
      await f.network.suspend();
      binding.resolve({ port: 42815 });
      await rejected;
      expect(f.client.connect).not.toHaveBeenCalled();
      expect(f.network.getSnapshot().status).toBe("disabled");
    } finally {
      binding.resolve({ port: 42815 });
      await f.close();
    }
  });

  it("keeps a later stop authoritative while the previous SDK client is closing", async () => {
    const f = fixture();
    const closing = deferred<void>();
    const closeStarted = deferred<void>();
    vi.mocked(f.client.close).mockImplementationOnce(() => {
      closeStarted.resolve();
      return closing.promise;
    });
    try {
      const starting = f.network.start(config);
      const rejected = expect(starting).rejects.toThrow("cancelled");
      await closeStarted.promise;
      await f.network.suspend();
      closing.resolve();
      await rejected;
      expect(f.client.connect).not.toHaveBeenCalled();
      expect(f.network.getSnapshot().status).toBe("disabled");
    } finally {
      closing.resolve();
      await f.close();
    }
  });

  it("fails closed if the saved loopback port cannot be rebound", async () => {
    const f = fixture();
    f.native.start.mockRejectedValueOnce(new Error("Address already in use"));
    try {
      await expect(f.network.start({ ...config, port: 42815 })).rejects.toThrow(
        "Address already in use",
      );
      expect(f.network.getSnapshot().status).toBe("error");
      expect(f.network.getSnapshot().origin).toBeUndefined();
      expect(f.native.ackRead).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it("suspends old streams while reserving the local origin against accidental reuse", async () => {
    const f = fixture();
    try {
      await f.network.start(config);
      f.emit({ type: "open", streamId: "tcp-3" });
      (await f.opened.promise).accept();
      await f.read.promise;
      await f.network.suspend();
      expect(f.native.close).toHaveBeenCalledWith(routeId, "tcp-3");
      expect(f.native.stop).not.toHaveBeenCalled();
      f.emit({ type: "open", streamId: "while-disabled" });
      expect(f.native.close).toHaveBeenCalledWith(routeId, "while-disabled");
    } finally {
      await f.close();
    }
  });
});

it("syncs friends only through the connected shared host and clears them on disconnect", async () => {
  const friends = createAunFriends(() => 1);
  const f = fixture(undefined, undefined, friends);
  try {
    await f.network.start(config);
    const command = f.sent[0] as unknown as Record<string, unknown>;
    expect(command).toMatchObject({ type: "t3.aun.friends.v1", kind: "sync" });
    const request = {
      aid: "qwen.example.org",
      label: "千问",
      ownerAid: host.aid,
      requestId: "invite-1",
      peerAid: "guest.example.org",
      revision: "rev-1",
      introduction: "请添加好友",
      createdAt: 1,
      expiresAt: 1000,
    };
    const reply = {
      type: "t3.aun.friends.v1",
      v: 1,
      kind: "snapshot",
      id: command.id,
      requests: [request],
    };
    f.receive(host.aid, "another-device", reply);
    expect(friends.getSnapshot()[0]?.requests).toEqual([]);
    f.receive(host.aid, host.deviceId, reply);
    expect(friends.getSnapshot()[0]?.requests).toEqual([request]);
    await f.network.dispose();
    expect(friends.getSnapshot()).toEqual([]);
  } finally {
    await f.close();
  }
});
