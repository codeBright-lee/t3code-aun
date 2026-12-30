import * as NodeNet from "node:net";
import { describe, expect, it, vi } from "vite-plus/test";
import { createTunnel, type TunnelFrame } from "./tunnel.ts";
import { startAunHost, type AunFriendMessage } from "./server.ts";

const sdk = vi.hoisted(() => ({
  handlers: new Map<string, (value: unknown) => void | Promise<void>>(),
  send: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(),
  close: vi.fn(async () => {}),
  load: vi.fn<() => unknown>(),
  storeClose: vi.fn(),
  register: vi.fn(async () => ({ ok: true })),
  bind: vi.fn(async () => ({ status: "completed" })),
  check: vi.fn(async () => ({ status: "not_applicable", owner_aid: null as string | null })),
}));
vi.mock("@agentunion/fastaun", () => ({
  AIDStore: class {
    loadAsync() {
      return Promise.resolve(
        sdk.load() ?? {
          ok: true,
          data: { aid: { deviceId: "linux-device", isPrivateKeyValid: () => true } },
        },
      );
    }
    register = sdk.register;
    close = sdk.storeClose;
  },
  AUNClient: class {
    on(event: string, handler: (value: unknown) => void) {
      sdk.handlers.set(event, handler);
      return { unsubscribe: () => sdk.handlers.delete(event) };
    }
    connect() {
      return Promise.resolve({ device_id: "linux-device" });
    }
    bindOwneraid = sdk.bind;
    checkOwnershipConsensus = sdk.check;
    call = sdk.send;
    close = sdk.close;
  },
}));

const phone = { aid: "phone.example.org", deviceId: "phone-device" };
const linux = { aid: "linux.example.org", deviceId: "linux-device" };
const options = {
  aid: linux.aid,
  aunPath: "/unused",
  encryptionSeed: "test-seed",
  host: "127.0.0.1",
  allowedPeers: [phone.aid],
};
const inbound = (frame: TunnelFrame, aid = phone.aid, encrypted = true) =>
  sdk.handlers.get("message.received")?.({
    from: aid,
    sender_device_id: phone.deviceId,
    encrypted,
    e2ee: { version: "v2" },
    payload: frame,
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function backend(listener: (socket: NodeNet.Socket) => void) {
  const server = NodeNet.createServer({ allowHalfOpen: true }, listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

describe("AUN fixed Linux backend", () => {
  it("reports terminal connection failures instead of staying connecting, and clears errors on recovery", async () => {
    sdk.handlers.clear();
    const onStatus = vi.fn();
    const host = await startAunHost({ ...options, port: 54321, onStatus });
    try {
      const stateChanged = sdk.handlers.get("state_change")!;
      await stateChanged({ state: "retry_backoff", error: "CA temporarily unavailable" });
      expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: "connecting" }));
      await stateChanged({ state: "connection_failed", error: "Gateway rejected the connection" });
      expect(onStatus).toHaveBeenLastCalledWith({
        state: "error",
        aid: options.aid,
        deviceId: "linux-device",
        error: "Gateway rejected the connection",
      });
      await stateChanged({ state: "ready" });
      expect(onStatus).toHaveBeenLastCalledWith({
        state: "ready",
        aid: options.aid,
        deviceId: "linux-device",
      });
    } finally {
      await host.close();
    }
  });

  it.each([true, false])("forwards authorized text messages (encrypted: %s)", async (encrypted) => {
    sdk.handlers.clear();
    sdk.send.mockReset();
    sdk.close.mockClear();
    const onMessage = vi.fn();
    const host = await startAunHost({ ...options, port: 54321, onMessage });
    try {
      const receive = sdk.handlers.get("message.received")!;
      const valid = {
        from: phone.aid,
        to: linux.aid,
        sender_device_id: phone.deviceId,
        message_id: "message-1",
        encrypted,
        e2ee: encrypted ? { version: "v2" } : undefined,
        payload: { type: "text", text: "run this task" },
      };
      await receive({ ...valid, from: "stranger.example.org" });
      await receive({ ...valid, encrypted: true, e2ee: undefined });
      await receive({ ...valid, encrypted: undefined });
      await receive({ ...valid, to: "other.example.org" });
      await receive({ ...valid, direction: "outbound_sync" });
      await receive({ ...valid, payload: { ...valid.payload, role: "reply" } });
      await receive({ ...valid, sender_device_id: "" });
      await receive({ ...valid, payload: { type: "file", text: "run this task" } });
      await receive({ ...valid, message_id: "" });
      await sdk.handlers.get("message.received")?.({
        ...valid,
      });
      expect(onMessage).toHaveBeenCalledExactlyOnceWith({
        peerAid: phone.aid,
        messageId: "message-1",
        text: "run this task",
        reply: expect.any(Function),
      });
    } finally {
      await host.close();
    }
  });

  it("returns a visible encrypted reply to the original peer and topic, with a stable message ID", async () => {
    sdk.handlers.clear();
    sdk.send.mockReset();
    sdk.send.mockResolvedValue({ status: "accepted" });
    const onMessage = vi.fn();
    const host = await startAunHost({ ...options, port: 54321, onMessage });
    try {
      await sdk.handlers.get("message.received")?.({
        from: phone.aid,
        to: linux.aid,
        sender_device_id: phone.deviceId,
        message_id: "request-1",
        encrypted: false,
        payload: { type: "text", text: "test", thread_id: "topic-1", request_id: "correlation-1" },
      });
      const message = onMessage.mock.calls[0]![0];
      await message.reply("done");
      expect(sdk.send).toHaveBeenLastCalledWith(
        "message.send",
        expect.objectContaining({
          to: phone.aid,
          message_id: expect.any(String),
          encrypt: true,
          need_render: true,
          payload: {
            type: "text",
            text: "done",
            role: "reply",
            thread_id: "topic-1",
            request_id: "correlation-1",
          },
        }),
        { p2pRoute: "gateway" },
      );
      const sentId = sdk.send.mock.calls.at(-1)![1].message_id;
      expect(String(sentId).length).toBeLessThanOrEqual(256);
      sdk.send.mockResolvedValueOnce({ status: "duplicate" });
      await message.reply("done");
      expect(sdk.send.mock.calls.at(-1)![1].message_id).toBe(sentId);
      sdk.send.mockResolvedValueOnce({ status: "rejected" });
      await expect(message.reply("done")).rejects.toThrow("confirmed");
      host.setAllowedPeers([]);
      const sends = sdk.send.mock.calls.length;
      await expect(message.reply("after revocation")).rejects.toThrow("authorized");
      expect(sdk.send).toHaveBeenCalledTimes(sends);
    } finally {
      await host.close();
    }
    const sends = sdk.send.mock.calls.length;
    await expect(onMessage.mock.calls[0]![0].reply("after close")).rejects.toThrow("stopped");
    expect(sdk.send).toHaveBeenCalledTimes(sends);
  });

  it("streams untouched HTTP bytes before EOF and preserves TCP half-close", async () => {
    sdk.handlers.clear();
    sdk.send.mockReset();
    sdk.close.mockClear();
    const request = deferred<Buffer>();
    const firstResponse = deferred<Uint8Array>();
    const socketClosed = deferred<void>();
    const service = await backend((socket) => {
      socket.once("data", (bytes) => {
        request.resolve(bytes);
        socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n");
      });
      socket.once("end", () => socket.end("0\r\n\r\n"));
      socket.once("close", () => socketClosed.resolve());
    });
    const client = createTunnel({
      send: async (_peer, frame) => {
        await inbound(frame);
      },
      accept: () => false,
      onOpen: () => {},
    });
    sdk.send.mockImplementation(async (_method, params) => {
      expect(params).toMatchObject({
        to: phone.aid,
        device_id: phone.deviceId,
        encrypt: true,
        ttl: 30,
      });
      await client.receive(linux, params.payload);
      return { storage: "volatile" };
    });
    const connections: Array<{ localPort: number; closed: boolean }> = [];
    const host = await startAunHost({
      ...options,
      port: service.port,
      onConnection: (event) => {
        connections.push(event);
      },
    });
    try {
      const stream = client.open(linux);
      stream.onData((data) => {
        firstResponse.resolve(data);
      });
      const finished = deferred<void>();
      stream.onEnd(() => {
        finished.resolve();
      });
      await stream.ready;
      const bytes = Buffer.from(
        "GET /api/test?unchanged=%2F HTTP/1.1\r\nHost: 127.0.0.1:54321\r\nAuthorization: Bearer fixture\r\n\r\n",
      );
      await stream.write(bytes);
      expect(await request.promise).toEqual(bytes);
      expect(Buffer.from(await firstResponse.promise).toString()).toContain("3\r\nabc\r\n");
      expect(connections[0]).toMatchObject({ closed: false });
      await stream.end();
      await finished.promise;
      await socketClosed.promise;
    } finally {
      client.close();
      await host.close();
      await service.close();
    }
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(connections.at(-1)?.closed).toBe(true);
  });

  it("rejects unauthorized or unencrypted opens and closes active sockets on disconnect", async () => {
    sdk.handlers.clear();
    sdk.send.mockReset();
    sdk.close.mockClear();
    const connected = deferred<NodeNet.Socket>();
    let count = 0;
    const service = await backend((socket) => {
      count++;
      socket.once("end", () => socket.end());
      connected.resolve(socket);
    });
    const client = createTunnel({
      send: async (_peer, frame) => {
        await inbound(frame);
      },
      accept: () => false,
      onOpen: () => {},
    });
    sdk.send.mockImplementation(async (_method, params) => {
      await client.receive(linux, params.payload);
      return { storage: "volatile" };
    });
    const host = await startAunHost({ ...options, port: service.port });
    try {
      await inbound(
        { type: "t3.network.v1", v: 1, id: "bad-peer", kind: "open" },
        "stranger.example.org",
      );
      await inbound(
        { type: "t3.network.v1", v: 1, id: "plaintext", kind: "open" },
        phone.aid,
        false,
      );
      const stream = client.open(linux);
      const socket = await connected.promise;
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      await stream.ready;
      expect(count).toBe(1);
      await sdk.handlers.get("state_change")?.({ state: "reconnecting" });
      socket.resume();
      await closed;
    } finally {
      client.close();
      await host.close();
      await service.close();
    }
  });

  it("keeps accepting request bytes when the backend sends FIN first", async () => {
    sdk.handlers.clear();
    sdk.send.mockReset();
    sdk.close.mockClear();
    const request = deferred<Buffer>();
    const service = await backend((socket) => {
      socket.end("first response");
      socket.once("data", (bytes) => request.resolve(bytes));
      socket.resume();
    });
    const client = createTunnel({
      send: async (_peer, frame) => {
        await inbound(frame);
      },
      accept: () => false,
      onOpen: () => {},
    });
    sdk.send.mockImplementation(async (_method, params) => {
      await client.receive(linux, params.payload);
      return { storage: "volatile" };
    });
    const host = await startAunHost({ ...options, port: service.port });
    try {
      const stream = client.open(linux);
      const ended = deferred<void>();
      const closed = deferred<void>();
      stream.onData(() => {});
      stream.onEnd(() => {
        ended.resolve();
      });
      stream.onClose(() => {
        closed.resolve();
      });
      await stream.ready;
      await Promise.race([
        ended.promise,
        closed.promise.then(() => {
          throw new Error("Tunnel closed before backend FIN was forwarded");
        }),
      ]);
      await Promise.race([
        stream.write(Buffer.from("request after backend FIN")),
        closed.promise.then(() => {
          throw new Error("Tunnel closed before reverse bytes were sent");
        }),
      ]);
      const bytes = await Promise.race([
        request.promise,
        closed.promise.then(() => {
          throw new Error("Tunnel closed before reverse bytes reached the backend");
        }),
      ]);
      expect(bytes.toString()).toBe("request after backend FIN");
      await stream.end();
    } finally {
      client.close();
      await host.close();
      await service.close();
    }
  });

  it("rejects non-loopback targets before constructing an SDK client", async () => {
    await expect(startAunHost({ ...options, host: "192.168.1.2", port: 80 })).rejects.toThrow(
      "loopback",
    );
  });

  it("fails a stream if the gateway would persist its frames", async () => {
    sdk.handlers.clear();
    sdk.send.mockReset();
    sdk.close.mockClear();
    const service = await backend((socket) => {
      socket.once("end", () => socket.end());
      socket.resume();
    });
    sdk.send.mockResolvedValue({ storage: "persistent" });
    const disconnected = deferred<void>();
    const host = await startAunHost({
      ...options,
      port: service.port,
      onConnection: (event) => {
        if (event.closed) disconnected.resolve();
      },
    });
    try {
      await inbound({ type: "t3.network.v1", v: 1, id: "volatile-only", kind: "open" });
      await disconnected.promise;
    } finally {
      await host.close();
      await service.close();
    }
  });
});

it("registers a new Linux agent as its own owner and verifies consensus before ready", async () => {
  sdk.load.mockReturnValueOnce({ ok: false, error: { code: "CERT_NOT_FOUND" } });
  sdk.load.mockReturnValueOnce({
    ok: true,
    data: { aid: { deviceId: "linux-device", isPrivateKeyValid: () => true } },
  });
  sdk.check.mockResolvedValueOnce({ status: "single_sided", owner_aid: options.aid });
  sdk.check.mockResolvedValueOnce({ status: "consensus", owner_aid: options.aid });
  const host = await startAunHost({ ...options, port: 54321 });
  try {
    expect(sdk.register).toHaveBeenCalledWith(options.aid, { type: "agent", owner: options.aid });
    expect(sdk.bind).toHaveBeenCalledWith(options.aid);
  } finally {
    await host.close();
  }
});

it("keeps friend commands inside the authorized encrypted AUN route and rechecks revocation", async () => {
  sdk.handlers.clear();
  sdk.send.mockReset();
  sdk.send.mockResolvedValue({ storage: "volatile" });
  const onFriends = vi.fn<(message: AunFriendMessage) => void>(),
    onMessage = vi.fn();
  const host = await startAunHost({ ...options, port: 54321, onFriends, onMessage });
  try {
    const receive = sdk.handlers.get("message.received")!;
    const valid = {
      from: phone.aid,
      to: linux.aid,
      sender_device_id: phone.deviceId,
      encrypted: true,
      e2ee: { version: "v2" },
      payload: { type: "t3.aun.friends.v1", v: 1, kind: "sync", id: "sync-1" },
    };
    await receive({ ...valid, encrypted: false });
    await receive({ ...valid, from: "other.example.org" });
    await receive({ ...valid, to: "other.example.org" });
    expect(onFriends).not.toHaveBeenCalled();
    await receive(valid);
    expect(onFriends).toHaveBeenCalledOnce();
    expect(onMessage).not.toHaveBeenCalled();
    const message = onFriends.mock.calls[0]![0];
    expect(message.isAuthorized()).toBe(true);
    await message.reply({
      type: "t3.aun.friends.v1",
      v: 1,
      kind: "snapshot",
      id: "sync-1",
      requests: [],
    });
    expect(sdk.send).toHaveBeenLastCalledWith(
      "message.send",
      expect.objectContaining({
        to: phone.aid,
        device_id: phone.deviceId,
        encrypt: true,
        ttl: 30,
        need_render: false,
      }),
      { p2pRoute: "gateway" },
    );
    host.setAllowedPeers([]);
    expect(message.isAuthorized()).toBe(false);
    await expect(
      message.reply({
        type: "t3.aun.friends.v1",
        v: 1,
        kind: "snapshot",
        id: "sync-1",
        requests: [],
      }),
    ).rejects.toThrow();
    expect(sdk.send).toHaveBeenCalledTimes(1);
  } finally {
    await host.close();
  }
});
